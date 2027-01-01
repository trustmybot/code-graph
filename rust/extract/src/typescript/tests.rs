use super::extract_typescript;
use crate::contract::{ExtractedEdge, ExtractedExport, WHOLE_EXPORT, WHOLE_MODULE};

fn symbols(language: &str, src: &str) -> Vec<String> {
    let out = extract_typescript(language, "src/a.ts", src).expect("an extraction");
    out.symbols
        .iter()
        .map(|s| {
            format!(
                "{} {} {}-{}",
                s.kind, s.qualified_name, s.start_line, s.end_line
            )
        })
        .collect()
}

fn edges(language: &str, src: &str) -> Vec<String> {
    let out = extract_typescript(language, "src/a.ts", src).expect("an extraction");
    out.edges
        .iter()
        .map(|e| format!("{} {} {} {}", e.src, e.kind, e.dst_name, e.line))
        .collect()
}

#[test]
fn a_class_its_method_field_and_calls_are_read() {
    let src = "export class A {\n  x = 1;\n  run() { return helper(); }\n}\nfunction helper() {}\n";
    assert_eq!(
        symbols("typescript", src),
        vec![
            "file src/a.ts 1-6",
            "type A 1-4",
            "field A.x 2-2",
            "method A.run 3-3",
            "function helper 5-5"
        ]
    );
    assert_eq!(edges("typescript", src), vec!["3 calls helper 3"]);
}

#[test]
fn a_generic_call_signature_on_its_own_line_is_repaired() {
    let src = "interface H {\n  a: T\n  <U>(b: U): U\n}\nfunction after() {}\n";
    let names = symbols("typescript", src);
    assert!(
        names.contains(&"function after 5-5".to_string()),
        "{names:?}"
    );
}

#[test]
fn sql_in_a_template_string_is_read_with_its_constant() {
    let src = "const T = 'users';\nfunction q() { return db.query(`SELECT * FROM ${T}`); }\n";
    let out = extract_typescript("javascript", "src/a.js", src).expect("an extraction");
    let reads: Vec<_> = out
        .edges
        .iter()
        .filter(|e| e.kind == "reads_data")
        .map(|e| e.dst_name.as_str())
        .collect();
    assert_eq!(reads, vec!["users"]);
}

#[test]
fn jsx_names_a_component_it_instantiates() {
    let src = "function App() { return <Button onClick={() => go()} />; }\n";
    let found = edges("tsx", src);
    assert!(
        found.contains(&"1 instantiates Button 1".to_string()),
        "{found:?}"
    );
}

/// The names of the file its functions reference by value, as `reader name`, in order.
/// Each `instantiates` edge as its source's name, its target, and how it is marked: `call`, `made`
/// or `plain`, which a class has to its base alone.
fn instantiations(src: &str) -> Vec<String> {
    let out = extract_typescript("tsx", "src/a.tsx", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| e.kind == "instantiates")
        .map(|e| {
            let mark = match (e.call, e.made) {
                (Some(1), None) => "call",
                (None, Some(1)) => "made",
                (None, None) => "plain",
                _ => "both",
            };
            format!(
                "{} {} {mark}",
                out.symbols[e.src].qualified_name, e.dst_name
            )
        })
        .collect()
}

#[test]
fn an_object_a_class_body_makes_outside_a_method_is_no_base_of_the_class() {
    let src = "class Base {}\nclass Part {}\nclass Other {}\nclass Q extends Base {\n  el = <Part />;\n  pair = <Other></Other>;\n  made = new Part();\n  static Inner = class extends Other {};\n  static { new Other(); }\n  show() { return <Part />; }\n}\nconst top = <Part />;\n";
    assert_eq!(
        instantiations(src),
        vec![
            "Q Base plain",
            "Q Part made",
            "Q Other made",
            "Q Part call",
            "Q Other call",
            "Q.show Part plain",
            "top Part plain",
        ]
    );
}

/// The types each heritage clause names, as `below above`, in order.
fn heritage(src: &str) -> Vec<String> {
    let out = extract_typescript("tsx", "src/a.tsx", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| e.heritage == Some(1))
        .map(|e| {
            assert_eq!(e.kind, "uses_type");
            format!("{} {}", out.symbols[e.src].qualified_name, e.dst_name)
        })
        .collect()
}

#[test]
fn a_heritage_clause_marks_the_types_it_names_and_no_other_use() {
    let types = "interface A {}\ninterface B<T> { t: T }\ninterface Row {}\n";
    for (written, above) in [
        ("class C implements A, B<Row> {}", vec!["C A", "C B"]),
        ("interface I extends B<Row> { a: A }", vec!["I B"]),
        ("class C { a: A }", vec![]),
        // One edge stands for both uses.
        ("class C<T extends A> implements A {}", vec!["C A"]),
        // A class expression has no symbol: the class around it implements nothing.
        ("class C { static D = class implements A {}; }", vec![]),
        ("function f(a: A) {}", vec![]),
    ] {
        assert_eq!(heritage(&format!("{types}{written}\n")), above, "{written}");
    }
}

#[test]
fn a_class_names_its_base_through_a_module_and_in_javascript() {
    assert_eq!(
        instantiations("import * as ns from 'kit';\nclass Q extends ns.Base {}\n"),
        vec!["Q Base plain"]
    );
    let out = extract_typescript(
        "javascript",
        "src/a.js",
        "class Base {}\nclass Q extends Base {}\n",
    )
    .expect("an extraction");
    let bases: Vec<&str> = out
        .edges
        .iter()
        .filter(|e| e.kind == "instantiates")
        .map(|e| e.dst_name.as_str())
        .collect();
    assert_eq!(bases, vec!["Base"]);
}

#[test]
fn an_element_of_an_imported_component_in_a_class_body_ends_its_lookup_at_the_import() {
    let src = "import { Card } from 'kit';\nclass Q {\n  el = <Card />;\n}\n";
    let out = extract_typescript("tsx", "src/a.tsx", src).expect("an extraction");
    let edge = out
        .edges
        .iter()
        .find(|e| e.kind == "instantiates")
        .expect("the element's edge");
    assert_eq!(edge.made, Some(1));
    assert_eq!(
        edge.external,
        Some(crate::contract::ExternalLookup::Import {
            module: "kit".to_string(),
            searched: None
        })
    );
}

fn value_reads(language: &str, src: &str) -> Vec<String> {
    references(language, src, false)
}

/// The members the file's functions read by value, as `reader member`, in order.
fn member_reads(language: &str, src: &str) -> Vec<String> {
    references(language, src, true)
}

/// The value references of a file, of members alone or of its own names alone.
fn references(language: &str, src: &str, of_members: bool) -> Vec<String> {
    let out = extract_typescript(language, "src/a.ts", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| e.kind == "references" && e.hint.is_some() == of_members)
        .map(|e| {
            let reader = &out.symbols[e.src].qualified_name;
            format!("{reader} {}", e.dst_name)
        })
        .collect()
}

#[test]
fn a_variable_of_the_file_is_read_in_each_value_position() {
    for read in [
        "return String(V)",
        "return V",
        "return `a ${V}`",
        "return 'a' + V",
        "return V === x",
        "return x ?? V",
        "return !V",
        "return x ? V : 1",
        "return () => V",
        "return (V)",
        "return { [V]: 1 }",
        "return x[V]",
        "return V in x",
        "return V.length",
        "switch (x) { case V: }",
        "if (V) {}",
        "while (V) {}",
        "for (; V; ) {}",
        "throw V",
        "x += V",
        "[x = V] = []",
    ] {
        for language in ["typescript", "javascript"] {
            let src = format!("const V = 'v';\nfunction f(x) {{ {read}; }}\n");
            let found = value_reads(language, &src);
            assert_eq!(found.len(), 1, "{language} {read}: {found:?}");
            assert!(found[0].ends_with(" V"), "{language} {read}: {found:?}");
        }
    }
    for read in [
        "return V as string",
        "return V!",
        "return V satisfies string",
        "return <string>V",
    ] {
        let src = format!("const V = 'v';\nfunction f() {{ {read}; }}\n");
        assert_eq!(value_reads("typescript", &src), vec!["f V"], "{read}");
    }
}

#[test]
fn a_member_is_read_where_a_name_is_and_nowhere_else() {
    for (read, expected) in [
        ("return x.m", "m"),
        ("return x?.m", "m"),
        ("return x['m']", "m"),
        ("return `${x.m}`", "m"),
        ("x.m.bind(x)", "m"),
        ("x.m[0] = 1", "m"),
        ("y = x.m", "m"),
        ("return typeof x.m", "m"),
        ("x.m()", ""),
        ("x.m?.()", ""),
        ("(x.m)()", ""),
        ("new x.m()", ""),
        ("x.m = y", ""),
        ("x.m += y", ""),
        ("x.m++", ""),
        ("delete x.m", ""),
        ("[x.m] = y", ""),
        ("({ a: x.m } = y)", ""),
        ("for (x.m of y) {}", ""),
        ("return x[y]", ""),
        ("return x.constructor", ""),
    ] {
        for language in ["typescript", "javascript"] {
            let src = format!("function f(x, y) {{ {read}; }}\n");
            let expected: Vec<String> = Some(expected)
                .filter(|m| !m.is_empty())
                .map(|m| format!("f {m}"))
                .into_iter()
                .collect();
            assert_eq!(member_reads(language, &src), expected, "{language} {read}");
        }
    }
    assert!(member_reads("typescript", "function f(x) { let y: typeof x.m.n; }\n").is_empty());
}

#[test]
fn a_name_a_file_destructures_or_loops_over_is_a_variable_of_it() {
    let src =
        "const { a: V, ...W } = o;\nfor (var X of list) {}\nfunction f() { return [V, W, X]; }\n";
    assert_eq!(value_reads("typescript", src), vec!["f V", "f W", "f X"]);
}

#[test]
fn a_name_that_is_hidden_written_called_exported_or_in_a_type_is_not_read() {
    for body in [
        "function f(V) { return V + 1; }",
        "function f({ V }) { return V + 1; }",
        "function f() { const V = 1; return V + 1; }",
        "function f() { const [V] = []; return V + 1; }",
        "function f() { { var V = 1; } return V + 1; }",
        "function f(x) { switch (x) { case 1: let V = 1; default: return V + 1; } }",
        "function f() { try {} catch (V) { return V + 1; } }",
        "function f() { for (const V of []) { g(V); } }",
        "const c = class V { f() { return [V]; } };",
        "function f() { V = 1; (V) = 1; V += 1; V++; (V)++; [V] = []; ({ V } = {}); ({ a: V } = {}); }",
        "function f() { return { V: 1 }; }",
        "function f(x) { return x.V; }",
        "function f() { return V() + (V)(); }",
        "export { V };",
        "export default V;",
    ] {
        for language in ["typescript", "javascript"] {
            let src = format!("let V = 1;\n{body}\n");
            assert_eq!(
                value_reads(language, &src),
                Vec::<String>::new(),
                "{language} {body}"
            );
        }
    }
    for body in [
        "function f() { enum V { A } return V.A; }",
        "namespace N { export const V = 1; export function f() { return V + 1; } }",
        "function f() { let x: typeof V; }",
        "function f() { let x: typeof V.a.b; }",
        "function f(x: { [V]: string }) {}",
        "interface I { [V](): void }",
        "function f(x: (V: string) => void) {}",
        "function f() { (V as number) = 1; V! = 1; [V!] = []; }",
        "async function f() { await V<string>(1); }",
        "function f() { V<import('m').T>(1); }",
    ] {
        let src = format!("let V = 1;\n{body}\n");
        assert_eq!(
            value_reads("typescript", &src),
            Vec::<String>::new(),
            "{body}"
        );
    }
}

#[test]
fn an_import_written_in_a_type_loads_nothing() {
    for typed in [
        "let a: import('./m').A;",
        "let a: import('./m').A[];",
        "let a: import('./m').A['b'];",
        "let a: import('./m').A['b'][];",
        "let a: import('./m').ns.A<string>[];",
        "let a: Promise<import('./m').A['b']>;",
        "let a: typeof import('./m');",
        "let a: typeof import('./m').x;",
        "type A = { b(): import('./m').A[]; c: import('./m').A['b'] };",
        "function f(a: import('./m').A[]): import('./m').A['b'] { return a; }",
        "const a = b as import('./m').A[];",
        "const a = b satisfies import('./m').A['b'];",
        "type A = B | import('./m').A[];",
        "type A = readonly import('./m').A[];",
        "type A = keyof import('./m').A['b'];",
        "interface A { b: import('./m').A[] }",
        "class C { a: import('./m').A[]; b?: import('./m').A['b']; }",
        "const a = f<import('./m').A[]>(1);",
        "const f = (a: import('./m').A[]) => a;",
    ] {
        let found = edges("typescript", typed);
        assert!(
            !found.iter().any(|e| e.contains(" imports ")),
            "{typed}: {found:?}"
        );
    }
}

/// The import edges a source gives, as `name from module as local`.
fn imports(src: &str) -> Vec<String> {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let imported = out.edges.iter().filter(|e| e.kind == "imports");
    imported
        .map(|e| {
            let local = e.local.as_deref().unwrap_or("-");
            format!(
                "{} from {} as {local}",
                e.dst_name,
                e.hint.as_deref().unwrap_or("-")
            )
        })
        .collect()
}

#[test]
fn a_namespace_import_imports_its_module_as_a_whole() {
    assert_eq!(
        imports("import * as api from './api';\nimport one, * as all from './b';\n"),
        vec![
            "* from ./api as api",
            "default from ./b as one",
            "* from ./b as all"
        ]
    );
}

#[test]
fn what_hides_a_namespace_import_is_no_module() {
    let call = |around: &str| {
        let src = format!("import * as api from './api';\nclass Box {{ get() {{}} }}\n{around}\n");
        let out = extract_typescript("typescript", "src/a.ts", &src).expect("an extraction");
        let edge = out.edges.iter().find(|e| e.dst_name == "get").cloned();
        let edge = edge.expect("the call's edge");
        (edge.hint.unwrap_or_default(), edge.bound)
    };
    let value = Some("value".to_string());
    for (around, hint, bound) in [
        ("function f() { api.get(); }", "api", None),
        ("function f(api) { api.get(); }", "api", value.clone()),
        (
            "function f() { function api() {} api.get(); }",
            "api",
            value.clone(),
        ),
        (
            "function f() { enum api { A } api.get(); }",
            "api",
            value.clone(),
        ),
        ("function f(api: Box) { api.get(); }", "Box", None),
    ] {
        assert_eq!(call(around), (hint.to_string(), bound), "{around}");
    }
}

#[test]
fn an_import_exported_again_is_no_read_of_it_and_any_other_use_is() {
    let of = |src: &str| value_reads("typescript", src);
    let import = "import { V, type T } from './v';\n";
    assert!(of(&format!("{import}export {{ V, V as W, T }};\n")).is_empty());
    for body in [
        "export default V;",
        "export { V }; g(V);",
        "g(V); export { V };",
    ] {
        assert_eq!(of(&format!("{import}{body}\n")).len(), 1, "{body}");
    }
    // The file's own function is read where the file exports it.
    assert_eq!(of("function f() {}\nexport { f };\n").len(), 1);
}

#[test]
fn a_declaration_written_as_the_default_export_is_marked() {
    let src = "export default function a() {}
export default
  class B { m() {} }
export default async function* c() {}
export function named(x = 1) { function inner() {} }
export const held = () => 1;
function late() {}
export default late;
";
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let marked: Vec<&str> = out
        .symbols
        .iter()
        .filter(|s| s.default_export == Some(1))
        .map(|s| s.qualified_name.as_str())
        .collect();
    assert_eq!(marked, vec!["a", "B", "c"]);
}

#[test]
fn each_re_export_is_an_edge_from_the_file() {
    let src = "import { d as e, f } from './b';
export { a, b as c } from './a';
export * from './a';
export * as ns from './a';
export { e, f as g, own };
export const own = 1;
";
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let found: Vec<String> = out
        .edges
        .iter()
        .filter(|e| e.kind == crate::contract::RE_EXPORT)
        .map(|e| {
            let hint = e.hint.as_deref().unwrap_or("-");
            format!("{} {} from {hint} line {}", e.src, e.dst_name, e.line)
        })
        .collect();
    assert_eq!(
        found,
        vec![
            "0 a from ./a line 2",
            "0 b from ./a line 2",
            "0 * from ./a line 3",
            "0 * from ./a line 4",
            "0 d from ./b line 5",
            "0 f from ./b line 5",
        ]
    );
}

/// Each import and re-export of `src`, as its kind, its name, and `type` when it is type-only.
fn import_marks(src: &str) -> Vec<String> {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| ["imports", crate::contract::RE_EXPORT].contains(&e.kind.as_str()))
        .map(|e| {
            let mark = if e.type_only == Some(1) { " type" } else { "" };
            format!("{} {}{mark}", e.kind, e.dst_name)
        })
        .collect()
}

#[test]
fn a_type_in_a_function_is_never_the_one_the_file_exports_under_its_name() {
    let src = "function wrap() { interface Row { a: 1 } type Size = 1; enum Color { Red } }
export interface Row { b: 2 }
export interface Row { c: 3 }
export type Size = 2;
export enum Color { Blue }";
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let types: Vec<(&str, usize, u32)> = out
        .symbols
        .iter()
        .filter(|s| s.kind == crate::contract::labels::TYPE)
        .map(|s| (s.qualified_name.as_str(), s.start_line as usize, s.exported))
        .collect();
    // The two exported declarations of `Row` are one interface.
    assert_eq!(
        types,
        [
            ("Row", 1, 0),
            ("Size", 1, 0),
            ("Color", 1, 0),
            ("Row", 2, 1),
            ("Size", 4, 1),
            ("Color", 5, 1),
        ]
    );
}

/// Each type of a file as `holder name@line`, no holder for one the file itself holds.
fn types_of(src: &str) -> Vec<String> {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let types = out
        .symbols
        .iter()
        .filter(|s| s.kind == crate::contract::labels::TYPE);
    types
        .map(|s| {
            let holder = &out.symbols[s.parent.expect("a holder")];
            let around = if holder.kind == crate::contract::labels::FILE {
                String::new()
            } else {
                format!("{} ", holder.qualified_name)
            };
            format!("{around}{}@{}", s.qualified_name, s.start_line)
        })
        .collect()
}

#[test]
fn a_type_of_each_function_is_a_symbol_of_its_own() {
    for declared in [
        "interface T { a: 1 }",
        "type T = 1;",
        "enum T { A }",
        "class T {}",
    ] {
        let src = format!(
            "function f() {{ {declared} }}\nconst g = () => {{ {declared} }};\nclass C {{ m() {{ {declared} }} }}\n{declared}\n"
        );
        assert_eq!(
            types_of(&src),
            ["f T@1", "g T@2", "C@3", "C.m T@3", "T@4"],
            "{declared}"
        );
    }
}

#[test]
fn types_of_two_blocks_of_a_function_are_two_and_those_one_scope_merges_are_one() {
    let src = "function f(x: number) {
  interface T { a: 1 }
  interface T { b: 2 }
  if (x) { type T = 1; } else { type T = 2; }
  { enum E { A } enum E { B = 1 } }
}";
    assert_eq!(types_of(src), ["f T@2", "f T@4", "f T@4", "f E@5"]);
    // The cases of a `switch` are one scope.
    let src = "function f(x: number) { switch (x) {
  case 1: interface T { a: 1 } break;
  default: interface T { b: 2 }
} }";
    assert_eq!(types_of(src), ["f T@2"]);
    // At the file's top a namespace is no symbol, and what merges is one.
    let src =
        "interface T { a: 1 }\nexport interface T { b: 2 }\nnamespace T { export const c = 1; }";
    assert_eq!(types_of(src), ["T@1"]);
}

#[test]
fn a_use_names_the_type_of_the_nearest_scope_around_it() {
    let src = "interface T {}
function f() {
  interface T { a: 1 }
  function inner(r: T) {}
  if (1) {
    type T = 1;
    function deep(r: T) {}
  }
}
function g() {
  interface T { b: 1 }
  interface T { c: 1 }
  function other(r: T) {}
}
function h(r: T) {}
function k() { class T {} function made(r: T) {} function held(r: typeof T) {} }
function l() { enum T { A } function red(r: T.A, of: typeof T) {} }
function m(x: number) { switch (x) { case 1: class T {} default: function cased(r: typeof T) {} } }";
    assert_eq!(
        type_uses(src),
        [
            "inner 4 T@3",
            "deep 7 T@6",
            "other 13 T@11",
            "h 15 T@1",
            "made 16 T@16",
            "held 16 T@16",
            "red 17 T@17",
            "red 17 T@17",
            "cased 18 T@18",
        ]
    );
}

#[test]
fn an_import_marked_type_is_type_only() {
    for (src, expected) in [
        (
            "import type { A, B as C } from './m';",
            vec!["imports A type", "imports B type"],
        ),
        ("import type D from './m';", vec!["imports default type"]),
        ("import type * as ns from './m';", vec!["imports * type"]),
        (
            "import { type A, type B as C } from './m';",
            vec!["imports A type", "imports B type"],
        ),
        (
            "import D, { type A, b } from './m';",
            vec!["imports default", "imports A type", "imports b"],
        ),
        // `type` as a name is no mark.
        ("import type from './m';", vec!["imports default"]),
        (
            "import type, { a } from './m';",
            vec!["imports default", "imports a"],
        ),
        ("import { type } from './m';", vec!["imports type"]),
        ("import { type as kind } from './m';", vec!["imports type"]),
        (
            "import { a, b as type } from './m';",
            vec!["imports a", "imports b"],
        ),
        ("import * as ns from './m';", vec!["imports *"]),
        // None of these names a type alone; the first makes no edge of an import that binds a name.
        ("import './m';", vec![]),
        (
            "async function f() { const { a } = await import('./m'); return a; }",
            vec!["imports a"],
        ),
        ("const { a } = require('./m');", vec!["imports a"]),
        // A type written with `import()` makes no import edge, by name or as a whole.
        (
            "let x: import('./m').T;\nlet y: typeof import('./m');",
            vec![],
        ),
    ] {
        assert_eq!(import_marks(src), expected, "{src}");
    }
}

#[test]
fn a_re_export_marked_type_is_type_only() {
    for (src, expected) in [
        (
            "export type { A, B as C } from './m';",
            vec!["re_exports A type", "re_exports B type"],
        ),
        (
            "export { type A, b } from './m';",
            vec!["re_exports A type", "re_exports b"],
        ),
        ("export type * from './m';", vec!["re_exports * type"]),
        ("export type * as ns from './m';", vec!["re_exports * type"]),
        ("export * from './m';", vec!["re_exports *"]),
        // One written apart from its import is type-only when either says so.
        (
            "import type { A } from './m';\nimport { b, type C, d } from './n';\nexport { A, b, C };\nexport type { d };",
            vec![
                "imports A type",
                "imports b",
                "imports C type",
                "imports d",
                "re_exports A type",
                "re_exports b",
                "re_exports C type",
                "re_exports d type",
            ],
        ),
    ] {
        assert_eq!(import_marks(src), expected, "{src}");
    }
}

#[test]
fn a_load_imports_from_the_path_the_file_gives() {
    let path = "import { join, resolve, dirname } from 'node:path';\n";
    let url = "import { fileURLToPath } from 'node:url';\n";
    for (head, written, module) in [
        ("", "'./b'", "./b"),
        ("", "`../b`", "../b"),
        ("", "'pkg/b'", "pkg/b"),
        ("const A = './b';\n", "`${A}.ts`", "./b.ts"),
        ("", "__dirname + '/b.ts'", "./b.ts"),
        ("", "new URL('../b.ts?x=1', import.meta.url)", "../b.ts"),
        ("", "new URL('b.ts', import.meta.url).href", "./b.ts"),
        (
            path,
            "join(import.meta.dir, '..', 'c', '.', 'b.ts')",
            "../c/b.ts",
        ),
        (path, "resolve('ignored', __dirname, 'b.ts')", "./b.ts"),
        (path, "join(dirname(__filename), 'b.ts')", "./b.ts"),
        (
            url,
            "fileURLToPath(new URL('./c/../b.ts', import.meta.url))",
            "./b.ts",
        ),
        (
            "const { join } = require('path');\n",
            "join(__dirname, 'b.ts')",
            "./b.ts",
        ),
    ] {
        let found = imports(&format!("{head}const m = await import({written});\n"));
        let wanted = format!("* from {module} as -");
        assert_eq!(found.last(), Some(&wanted), "{head}{written}");
    }
}

#[test]
fn a_path_the_file_does_not_give_is_said() {
    let path = "import { join, resolve } from 'path';\n";
    for (head, written) in [
        ("", "name"),
        ("", "`./${name}`"),
        ("let A = './b';\n", "A"),
        ("const A = B; const B = A;\n", "A"),
        ("", "join(__dirname, 'b')"),
        ("function join() {}\n", "join(__dirname, 'b')"),
        (path, "join(process.cwd(), 'b')"),
        (path, "resolve('b')"),
        ("", "__filename"),
        // The folder's own name is not known, so neither is one that begins with it.
        ("", "__dirname + 'b'"),
    ] {
        let found = imports(&format!("{head}const m = await import({written});\n"));
        let wanted = format!("{written} from <unknown path> as -");
        assert_eq!(found.last(), Some(&wanted), "{head}{written}");
    }
}

#[test]
fn a_path_from_another_file_s_constant_keeps_what_it_is_made_of() {
    use super::paths::{By, Value};
    let named = |names: &[&str]| Value::Named {
        module: "./p".to_string(),
        names: names.iter().map(|n| n.to_string()).collect(),
    };
    let text = |t: &str| Value::Text(t.to_string());
    let made = |by, of: &[Value]| Value::Made {
        by,
        of: of.to_vec(),
    };
    let join = "import { join } from 'path';\n";
    for (head, written, wanted) in [
        ("import { ROOT } from './p';\n", "ROOT", named(&["ROOT"])),
        ("import { ROOT as R } from './p';\n", "R", named(&["ROOT"])),
        ("import P from './p';\n", "P", named(&["default"])),
        (
            "import * as p from './p';\n",
            "p.at.ROOT",
            named(&["at", "ROOT"]),
        ),
        (
            "const { ROOT: R } = require('./p');\n",
            "R",
            named(&["ROOT"]),
        ),
        ("const p = require('./p');\n", "p.ROOT", named(&["ROOT"])),
        (
            "import * as p from './p';\nconst { ROOT: R } = p;\n",
            "R",
            named(&["ROOT"]),
        ),
        (
            "import { ROOT } from './p';\nconst A = ROOT;\n",
            "`${A}/b.ts`",
            made(By::Sum, &[named(&["ROOT"]), text("/b.ts")]),
        ),
        (
            "import { ROOT } from './p';\n",
            "join(ROOT, 'b.ts')",
            made(By::Join, &[named(&["ROOT"]), text("b.ts")]),
        ),
        (
            "import { HERE } from './p';\n",
            "new URL('b.ts', HERE).href",
            made(
                By::Href,
                &[made(By::Url, &[text("b.ts"), named(&["HERE"])])],
            ),
        ),
    ] {
        let src = format!("{join}{head}const m = await import({written});\n");
        let out = extract_typescript("typescript", "src/a.ts", &src).expect("an extraction");
        let load = |edges: &[crate::ExtractedEdge], start: &str| {
            let starts =
                |e: &&crate::ExtractedEdge| e.hint.as_deref().is_some_and(|h| h.starts_with(start));
            edges.iter().find(starts).cloned().expect("a load's edge")
        };
        let hint = load(&out.edges, "<path of>").hint.expect("a hint");
        assert_eq!(Value::of_hint(&hint), Some(wanted), "{src}");
        // What stands when no file gives the path.
        let [unfinished] = &out.unfinished[..] else {
            panic!("one path: {:?}", out.unfinished);
        };
        assert_eq!(unfinished.path, hint);
        let unknown = load(&unfinished.changes[0].edges, "<unknown path>");
        assert_eq!(unknown.dst_name, written);
    }
    for (head, written) in [
        ("import { ROOT } from './p';\n", "f(ROOT)"),
        ("import { ROOT } from './p';\n", "join(ROOT, name)"),
        ("import * as p from './p';\n", "p"),
        ("import * as p from './p';\n", "p[ROOT]"),
        ("import { ROOT } from './p';\nlet A = ROOT;\n", "A"),
        ("import { ROOT } from './p';\n", "process.env.ROOT ?? ROOT"),
    ] {
        let found = imports(&format!("{join}{head}const m = await import({written});\n"));
        let wanted = format!("{written} from <unknown path> as -");
        assert_eq!(found.last(), Some(&wanted), "{head}{written}");
        assert!(!found.iter().any(|f| f.contains("<path of>")), "{found:?}");
    }
    let hidden = "import { ROOT } from './p';\nfunction f(ROOT) { return import(ROOT); }\n";
    assert_eq!(
        imports(hidden).last().map(String::as_str),
        Some("ROOT from <unknown path> as -")
    );
}

#[test]
fn an_unfinished_path_keeps_the_edges_of_one_the_file_shows_unknown() {
    let code = "import { Plugin } from './plugin';
const plugin: Plugin = require(PATH);
plugin.start(); plugin.start(); plugin.host; plugin.host;
const { Shop, open: go } = await import(PATH);
class Own extends Shop {}
class Mine extends Shop {}
function f() { const s = new Shop(); s.sell(); Shop.make(); return go(go); }
import(PATH).then((m: Plugin) => m.stop());
const Tool = (await import(PATH)).Tool;
Tool.run(Tool.size, Shop);
const view = <Shop a={plugin.host}><plugin.View /></Shop>;
import(OTHER).then(({ last }) => last());
function twice(Page: any) {
  { const { Page } = require(PATH); <Page />; }
  return <Page />;
}
";
    let of = |head: &str| {
        let src = format!("{head}\n{code}");
        extract_typescript("tsx", "src/a.tsx", &src).expect("an extraction")
    };
    // Of one length, so each position is the same; neither line has an edge but its import.
    let mut made = of("import { PATH, OTHER } from './p';");
    let known = of("import { PXTH, OTXER } from './p';");
    assert_eq!(made.unfinished.len(), 2);
    assert!(known.unfinished.is_empty());
    let mut changes: Vec<_> = made.unfinished.drain(..).flat_map(|u| u.changes).collect();
    changes.sort_by_key(|c| std::cmp::Reverse(c.at));
    for c in changes {
        made.edges.splice(c.at..c.at + c.count, c.edges);
    }
    let but_the_constants = |edges: Vec<crate::ExtractedEdge>| -> Vec<_> {
        let constant = |e: &crate::ExtractedEdge| {
            e.hint.as_deref() == Some("./p")
                || e.kind == "references" && ["PATH", "OTHER"].contains(&e.dst_name.as_str())
        };
        edges.into_iter().filter(|e| !constant(e)).collect()
    };
    assert_eq!(
        but_the_constants(made.edges),
        but_the_constants(known.edges)
    );
}

#[test]
fn a_file_keeps_the_constants_it_exports_that_may_be_a_path() {
    let src = "import { join } from 'path';
import { BASE } from './base';
export const ROOT = join(import.meta.dir, '..');
const CLI = 'src/cli.ts';
export { CLI as MAIN };
export const UP = BASE + '/x';
const inner = 'not exported';
export let written = 'a let';
export var older = 'a var';
export const given = process.env.ROOT;
export const either = process.env.ROOT ?? 'a';
export const called = make('a');
export const lines = `a
b`;
export const { taken } = { taken: 'a' };
export function f() { const local = 'a'; return local; }
";
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let kept: Vec<&str> = out.constants.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(kept, ["ROOT", "CLI", "UP"]);
    let json = serde_json::to_string(&out.constants[0]).expect("json");
    assert_eq!(json, r#"{"name":"ROOT","value":{"path":"./.."}}"#);
}

#[test]
fn a_load_awaited_among_others_gives_its_names() {
    let load = |pattern: &str, list: &str| {
        imports(&format!("const {pattern} = await Promise.all({list});\n"))
    };
    let two = "[import('./b'), import('./c')]";
    for (pattern, list, wanted) in [
        ("[{ a }, m]", two, ["a from ./b as a", "* from ./c as -"]),
        ("[{ a: x, d }]", two, ["a from ./b as x", "d from ./b as d"]),
        ("[, { d }]", two, ["* from ./b as -", "d from ./c as d"]),
        ("[...all]", two, ["* from ./b as -", "* from ./c as -"]),
        (
            "[one, { a }, { d }]",
            "[f(), import('./b'), import('./c'), ...rest]",
            ["a from ./b as a", "d from ./c as d"],
        ),
        (
            "[{ a }, { d }]",
            "[...rest, import('./b'), import('./c')]",
            ["* from ./b as -", "* from ./c as -"],
        ),
    ] {
        let found = load(pattern, list);
        assert_eq!(found[..2], wanted, "{pattern} of {list}");
    }
    let own =
        "const Promise = { all: (l) => l };\nconst [{ a }] = await Promise.all([import('./b')]);\n";
    assert_eq!(imports(own), ["* from ./b as -"]);
}

/// The files a source runs or reads, as `kind path`.
fn files(src: &str) -> Vec<String> {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let used = out
        .edges
        .iter()
        .filter(|e| ["runs", "reads_file"].contains(&e.kind.as_str()));
    used.map(|e| format!("{} {}", e.kind, e.hint.as_deref().unwrap_or("-")))
        .collect()
}

#[test]
fn a_call_of_the_runtime_names_the_files_it_runs_and_reads() {
    let head = "import { join } from 'node:path';\nconst S = join(import.meta.dir, 's.ts');\n";
    let child = "import { spawn, spawnSync as start, execFile, execFileSync, fork } from 'node:child_process';\n";
    let fs = "import { readFileSync, promises } from 'fs';\nimport { readFile } from 'node:fs/promises';\n";
    for (import, call, wanted) in [
        (child, "spawn(S)", "runs ./s.ts"),
        (
            child,
            "start(process.execPath, ['run', S, '--dry'])",
            "runs ./s.ts",
        ),
        (child, "execFile(S, () => {})", "runs ./s.ts"),
        (
            child,
            "execFileSync('node', [S as string, ...more])",
            "runs ./s.ts",
        ),
        (
            child,
            "fork(new URL('../b.ts', import.meta.url))",
            "runs ../b.ts",
        ),
        (
            "import * as cp from 'child_process';\n",
            "cp.spawn('node', [S])",
            "runs ./s.ts",
        ),
        (
            "const cp = require('child_process');\n",
            "cp.fork(S)",
            "runs ./s.ts",
        ),
        ("", "Bun.spawn(['bun', S], { cwd: here })", "runs ./s.ts"),
        ("", "Bun.spawnSync({ cmd: ['bun', S] })", "runs ./s.ts"),
        (
            "import { spawn } from 'bun';\n",
            "spawn(['bun', S])",
            "runs ./s.ts",
        ),
        (
            "",
            "new Worker(new URL('./w.ts', import.meta.url).href)",
            "runs ./w.ts",
        ),
        (
            "import { Worker as W } from 'node:worker_threads';\n",
            "new W(S)",
            "runs ./s.ts",
        ),
        (fs, "readFileSync(S, 'utf8')", "reads_file ./s.ts"),
        (
            fs,
            "readFile(new URL('../b.md', import.meta.url))",
            "reads_file ../b.md",
        ),
        (fs, "promises.readFile(S)", "reads_file ./s.ts"),
        (
            "import fs from 'node:fs';\n",
            "fs.promises.readFile(S)",
            "reads_file ./s.ts",
        ),
        (
            "import fs from 'node:fs';\n",
            "fs.readFile(S, () => {})",
            "reads_file ./s.ts",
        ),
        ("", "Bun.file(S).text()", "reads_file ./s.ts"),
    ] {
        assert_eq!(
            files(&format!("{import}{head}{call};\n")),
            [wanted],
            "{import}{call}"
        );
    }
}

#[test]
fn a_run_or_a_read_that_is_not_proven_names_no_file() {
    let head = "import { join } from 'node:path';\nconst S = join(import.meta.dir, 's.ts');\n";
    let child = "import { spawn, exec, execSync } from 'node:child_process';\n";
    for (import, call) in [
        (child, "execSync(`node ${S}`)"),
        (child, "exec('node ' + S)"),
        (child, "spawn(`node ${S}`, { shell: true })"),
        // The working folder is not known.
        (child, "spawn('node', ['./s.ts'])"),
        (child, "spawn('node', [join(process.cwd(), 's.ts')])"),
        (child, "spawn('node', [name, `./${name}.ts`])"),
        (child, "spawn('node', [], { cwd: S })"),
        (child, "function f(spawn) { spawn('node', [S]); }"),
        ("", "spawn('node', [S])"),
        ("import { spawn } from './own';\n", "spawn('node', [S])"),
        (
            "import { spawn } from 'cross-spawn';\n",
            "spawn('node', [S])",
        ),
        (
            "const Bun = { spawn() {}, file() {} };\n",
            "Bun.spawn(['bun', S]); Bun.file(S)",
        ),
        ("class Worker {}\n", "new Worker(S)"),
        ("import { Worker } from './own';\n", "new Worker(S)"),
        ("", "readFileSync(S)"),
        ("import fs from './own';\n", "fs.readFileSync(S)"),
        ("import fs from 'fs';\n", "fs.writeFileSync(S, '')"),
        ("import fs from 'fs';\n", "fs.readFileSync('s.ts')"),
        (
            "import fs from 'fs';\n",
            "fs.readFileSync(import.meta.filename)",
        ),
        ("import fs from 'fs';\n", "store.promises.readFile(S)"),
    ] {
        let found = files(&format!("{import}{head}{call};\n"));
        assert!(found.is_empty(), "{import}{call}: {found:?}");
    }
}

#[test]
fn a_process_with_arguments_that_are_not_proven_runs_an_unknown_script() {
    let head = "import { spawn } from 'node:child_process';\nconst S = `${import.meta.dir}/s.ts`;\nconst args = [S];\n";
    for (code, found) in [
        ("spawn('node', args);", "runs ./s.ts"),
        (
            "spawn('node', args); args.push('x');",
            "runs <unknown path>",
        ),
        (
            "spawn('node', args); delete args[0];",
            "runs <unknown path>",
        ),
        ("spawn('node', other);", "runs <unknown path>"),
        (
            "spawn('node', [...(dry ? ['a'] : [])]);",
            "runs <unknown path>",
        ),
    ] {
        assert_eq!(files(&format!("{head}{code}\n")), [found], "{code}");
    }
}

/// Each name the file at `path` exports of its own, as `name=original`, sorted, less what a CommonJS
/// module is as a whole.
fn exports_at(path: &str, src: &str) -> Vec<String> {
    let language = if path.ends_with("js") {
        "javascript"
    } else {
        "typescript"
    };
    let out = extract_typescript(language, path, src).expect("an extraction");
    let mut names: Vec<String> = out
        .exports
        .iter()
        .filter_map(|e| match e {
            ExtractedExport::Name {
                name,
                original,
                source: None,
                target: None,
            } if name != WHOLE_EXPORT => Some(format!("{name}={original}")),
            _ => None,
        })
        .collect();
    names.sort();
    names
}

#[test]
fn an_es_module_names_every_declaration_it_exports() {
    for (src, wanted) in [
        (
            "export function a(): void;\nexport function a() {}\nfunction b() {}",
            vec!["a=a"],
        ),
        (
            "export const a = 1, { b, c: d } = f();",
            vec!["a=a", "b=b", "d=d"],
        ),
        (
            "export abstract class A {}\nexport interface B {}\nexport type C = 1;\nexport enum D {}",
            vec!["A=A", "B=B", "C=C", "D=D"],
        ),
        (
            "export declare function a(): void;\nexport declare const b: 1;",
            vec!["a=a", "b=b"],
        ),
        ("export\nfunction a() {}", vec!["a=a"]),
        ("function a() {}\nexport { a, a as b };", vec!["a=a", "b=a"]),
        ("export default function a() {}", vec!["default=a"]),
        ("const a = 1;\nexport = { a, b: a };", vec!["a=a", "b=a"]),
        (
            "export const a = 1;\nmodule.exports = { b: a };",
            vec!["a=a"],
        ),
    ] {
        assert_eq!(exports_at("a.ts", src), wanted, "{src}");
    }
    let ambient = "declare function a(): void;\n";
    assert_eq!(exports_at("a.d.ts", ambient), ["a=a"]);
    assert!(exports_at("a.d.ts", &format!("{ambient}export {{}};")).is_empty());
}

#[test]
fn a_commonjs_module_names_what_it_is_known_to_export() {
    let head = "function f() {}\nfunction g() {}\n";
    for (src, wanted) in [
        ("exports.a = f; module.exports.b = g;", vec!["a=f", "b=g"]),
        ("exports['a'] = f;", vec!["a=f"]),
        ("exports.a = exports.b = f;", vec!["a=f", "b=f"]),
        ("exports.a = void 0; exports.a = f;", vec!["a=f"]),
        (
            "Object.defineProperty(exports, '__esModule', { value: true }); exports.a = f;",
            vec!["a=f"],
        ),
        (
            "module.exports = { f, a: g, b() {}, c: f(), d: () => 1 };",
            vec!["a=g", "f=f"],
        ),
        (
            "exports = module.exports = { f }; exports.a = g;",
            vec!["a=g", "f=f"],
        ),
        (
            "module.exports = exports = { f }; exports.a = g;",
            vec!["a=g", "f=f"],
        ),
        ("module.exports = f; module.exports.a = g;", vec!["a=g"]),
        // A later write may replace the name, or the whole object.
        ("module.exports = { f, ...g(), a: g };", vec!["a=g"]),
        ("exports.a = f; exports.a = g;", vec![]),
        ("exports.a = f; module.exports = {};", vec![]),
        ("module.exports = {}; exports.a = f;", vec![]),
        ("exports = { f };", vec![]),
        ("module.exports = { f }; module.exports = { f: g };", vec![]),
        ("exports.a = f; exports[g()] = g;", vec![]),
        ("exports.a = f; Object.assign(exports, g());", vec![]),
        ("const api = module.exports = { f }; api.f = g;", vec![]),
        ("const api = exports; exports.a = f; api.a = g;", vec![]),
        ("module.exports = require('./b');", vec![]),
        // Not this module's exports, or not the file's own name.
        ("function h(exports) { exports.a = f; }", vec![]),
        ("const exports = {}; exports.a = f;", vec![]),
        ("function h(f) { exports.a = f; }", vec![]),
    ] {
        assert_eq!(exports_at("a.js", &format!("{head}{src}")), wanted, "{src}");
    }
}

/// Each name the file exports as a function written in place, as `name=symbol:line`, sorted.
fn in_place_at(src: &str) -> Vec<String> {
    let out = extract_typescript("javascript", "a.js", src).expect("an extraction");
    let mut names: Vec<String> = out
        .exports
        .iter()
        .filter_map(|e| match e {
            ExtractedExport::Name {
                name,
                target: Some(row),
                ..
            } if name != WHOLE_EXPORT => {
                let symbol = &out.symbols[*row];
                Some(format!(
                    "{name}={}:{}",
                    symbol.qualified_name, symbol.start_line
                ))
            }
            _ => None,
        })
        .collect();
    names.sort();
    names
}

#[test]
fn a_function_written_in_place_is_exported_by_its_place() {
    // Another function of the name comes first, so only the place tells them apart.
    let head = "function put() {}\n";
    for value in [
        "function () {}",
        "function put() {}",
        "function other() {}",
        "() => 1",
        "async () => 1",
        "async function () {}",
        "function* () {}",
        "async function* put() {}",
        "(function () {})",
    ] {
        for src in [
            format!("exports.put = {value};"),
            format!("module.exports.put = {value};"),
            format!("module.exports = {{ put: {value} }};"),
            format!("module.exports = Object.freeze({{ put: {value} }});"),
            format!("const api = {{ put: {value} }}; module.exports = api;"),
            format!("const api = Object.freeze({{ put: {value} }}); module.exports = api;"),
        ] {
            assert_eq!(in_place_at(&format!("{head}{src}")), ["put=put:2"], "{src}");
        }
        let held = format!("{}const put = exports.put = {value};", "\n");
        assert_eq!(in_place_at(&held), ["put=put:2"], "{held}");
        // The variable and the export are one function.
        let out = extract_typescript("javascript", "a.js", &held).expect("an extraction");
        assert_eq!(
            out.symbols
                .iter()
                .filter(|s| s.qualified_name == "put")
                .count(),
            1
        );
    }
    for (src, wanted) in [
        ("module.exports = { put() {} };", vec!["put=put:2"]),
        ("module.exports = { async put() {} };", vec!["put=put:2"]),
        ("module.exports = { *put() {} };", vec!["put=put:2"]),
        ("exports.a = exports.b = () => 1;", vec!["a=b:2", "b=b:2"]),
        (
            "const api = { put() {} }; api.put(); const { put: p } = api; Object.freeze(api); module.exports = api;",
            vec!["put=put:2"],
        ),
        (
            "const api = { put() {} }; function h(api) { api.put = 1; } exports = module.exports = api;",
            vec!["put=put:2"],
        ),
    ] {
        assert_eq!(in_place_at(&format!("{head}{src}")), wanted, "{src}");
    }
}

#[test]
fn what_an_in_place_export_is_not_known_to_be_names_nothing() {
    let head = "function f() {}\nfunction g() {}\n";
    for src in [
        "exports.a = class {};",
        "exports.a = class A {};",
        "exports.a = g(() => 1);",
        "exports['a'] = () => 1;",
        "module.exports = { get a() { return f; } };",
        "module.exports = { a() {}, a() {} };",
        "exports.a = () => 1; exports.a = () => 2;",
        "exports.a = () => 1; exports.a = g(exports.a);",
        "exports.a ||= () => 1;",
        "exports.a = () => 1; Object.assign(exports, g());",
        "(function () { exports.a = () => 1; })();",
        "(function () { exports.a = f; })();",
        "(() => { module.exports = { a: f }; })();",
        "(function (e) { e.a = () => 1; })(exports);",
        "const api = { a() {}, b: f }; api.a = g; module.exports = api;",
        "const api = { a() {}, b: f }; module.exports = api; api['a'] = g;",
        "const api = { a() {}, b: f }; delete api.a; module.exports = api;",
        "const api = { a() {}, b: f }; [api.a] = g(); module.exports = api;",
        "const api = { a() {}, b: f }; for (api.a of g()) {} module.exports = api;",
        "const api = { a() {}, b: f }; Object.assign(api, g()); module.exports = api;",
        "const api = { a() {}, b: f }; const other = api; module.exports = api;",
        "const api = { a() {}, b: f }; g({ api }); module.exports = api;",
        "let api = { a() {}, b: f }; api = g(); module.exports = api;",
        "var api = { a() {}, b: f }; var api = g(); module.exports = api;",
        "module.exports = api; var api = { a() {}, b: f };",
        "if (g()) { var api = { a() {}, b: f }; } module.exports = api;",
        "const api = g({ a() {}, b: f }); module.exports = api;",
    ] {
        let src = format!("{head}{src}");
        assert!(in_place_at(&src).is_empty(), "{src}");
        assert!(exports_at("a.js", &src).is_empty(), "{src}");
    }
}

#[test]
fn a_name_set_on_what_a_commonjs_module_exports_is_exported() {
    let head = "function f() {}\nfunction g() {}\nconst put = require('./put');\n";
    for (src, wanted) in [
        ("module.exports = f; f.a = g;", vec!["a=g"]),
        ("f.a = g; module.exports = f;", vec!["a=g"]),
        (
            "module.exports = f; f.a = g; f.default = f;",
            vec!["a=g", "default=f"],
        ),
        (
            "class A { m() { return new A(); } } A.a = g; module.exports = A;",
            vec!["a=g"],
        ),
        ("let v = f(); v.a = g; module.exports = v;", vec!["a=g"]),
        (
            "const v = { f }; v.a = g; module.exports = v;",
            vec!["a=g", "f=f"],
        ),
        (
            "const api = module.exports = { f }; api.a = g;",
            vec!["a=g", "f=f"],
        ),
        (
            "const api = (module.exports = f); api.a = g; f.b = g;",
            vec!["a=g", "b=g"],
        ),
        (
            "const api = exports = module.exports = {}; api.a = g; exports.b = g;",
            vec!["a=g", "b=g"],
        ),
        (
            "const api = module.exports = { f }; api.default = api;",
            vec!["default=api", "f=f"],
        ),
        (
            "module.exports = f; f.a = g; exports.default = module.exports;",
            vec!["a=g"],
        ),
        // A call it is handed to can only add names.
        ("module.exports = f; f.a = g; f(f); new g(f);", vec!["a=g"]),
        ("exports.a = g; f(exports);", vec!["a=g"]),
        (
            "const api = { f }; g(api); module.exports = api;",
            vec!["f=f"],
        ),
        (
            "module.exports = f; f.a = g; Object.defineProperty(f, 'b', {});",
            vec!["a=g"],
        ),
        (
            "module.exports = f; f.a = g; g({}, f.a, f instanceof g, typeof f);",
            vec!["a=g"],
        ),
        // A name given two values, or set in a function, is not known; the others are.
        (
            "module.exports = f; f.a = f; f.a = g; f.b = g;",
            vec!["b=g"],
        ),
        (
            "module.exports = f; f.a = f; function h() { f.a = g; } f.b = g;",
            vec!["b=g"],
        ),
        // Not the object the module exports.
        ("module.exports = f; function h(f) { f.a = g; }", vec![]),
        ("f.a = g; module.exports = { f };", vec!["f=f"]),
        ("module.exports = f; g.a = g;", vec![]),
        // What it holds is not known.
        (
            "module.exports = f; f.a = g; Object.assign(f, g());",
            vec![],
        ),
        (
            "module.exports = f; f.a = g; Object.defineProperties(f, g());",
            vec![],
        ),
        ("module.exports = f; f.a = g; f[g()] = f;", vec![]),
        ("module.exports = f; f.a = g; delete f.a;", vec![]),
        ("module.exports = f; f.a = g; [f.a] = g();", vec![]),
        ("module.exports = f; f.a = g; (f.a)++;", vec![]),
        (
            "module.exports = f; f.a = g; const other = f; other.a = f;",
            vec![],
        ),
        (
            "module.exports = f; f.a = g; g.other = f; g.other.a = f;",
            vec![],
        ),
        (
            "module.exports = f; f.a = g; f.self = f; f.self.a = f;",
            vec![],
        ),
        ("module.exports = f; f.a = g; g({ f });", vec![]),
        ("let v = f; v = g; v.a = g; module.exports = v;", vec![]),
        (
            "let v = f; ({ v } = g()); v.a = g; module.exports = v;",
            vec![],
        ),
        ("module.exports = f; f.a = g; module.exports = g;", vec![]),
        ("let v; v = module.exports = f; v.a = g;", vec![]),
    ] {
        assert_eq!(exports_at("a.js", &format!("{head}{src}")), wanted, "{src}");
    }
    assert_eq!(
        in_place_at("function f() {}\nf.put = () => 1;\nmodule.exports = f;"),
        ["put=put:2"]
    );
}

#[test]
fn a_commonjs_module_says_what_it_is_as_a_whole_and_which_names_are_modules() {
    let held = |src: &str| {
        let src = format!("const put = require('./put');\nfunction f() {{}}\n{src}");
        let out = extract_typescript("javascript", "a.js", &src).expect("an extraction");
        let each = out.exports.iter().map(|e| match e {
            ExtractedExport::Name {
                name,
                original,
                source: None,
                ..
            } => format!("{name}={original}"),
            ExtractedExport::Held {
                name,
                original,
                source,
            } => format!("{name}={original} of {source}"),
            other => format!("{other:?}"),
        });
        each.collect::<Vec<String>>()
    };
    for (src, wanted) in [
        ("module.exports = f;", vec!["export==f"]),
        ("module.exports = put;", vec!["export==put of ./put"]),
        ("const api = module.exports = {};", vec!["export==api"]),
        (
            "module.exports = f; Object.assign(f, put);",
            vec!["export==f"],
        ),
        (
            "module.exports = f; f.a = put;",
            vec!["export==f", "a=put of ./put"],
        ),
        ("exports.a = put;", vec!["a=put of ./put"]),
        ("module.exports = { a: put };", vec!["a=put of ./put"]),
        ("let v = require('./v'); v = f; exports.a = v;", vec!["a=v"]),
        ("const v = require('./v').v; exports.a = v;", vec!["a=v"]),
        ("module.exports = f; module.exports = put;", vec![]),
        ("function h() { module.exports = f; }", vec![]),
        ("module.exports = require('./put');", vec![]),
    ] {
        assert_eq!(held(src), wanted, "{src}");
    }
}

/// The uses of a type a file writes, as `owner line name`, or `owner line name from module#path` for
/// an imported one, in order.
fn type_uses(src: &str) -> Vec<String> {
    let out = extract_typescript("tsx", "src/a.tsx", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| e.kind == "uses_type")
        .map(|e| {
            let owner = &out.symbols[e.src].qualified_name;
            let target = match (&e.hint, &e.key, e.target) {
                (Some(module), Some(path), None) => {
                    format!("{} from {module}#{}", e.dst_name, path.join("."))
                }
                (None, None, Some(row)) => format!(
                    "{}@{}",
                    out.symbols[row].qualified_name, out.symbols[row].start_line
                ),
                other => panic!("no such use: {other:?}"),
            };
            format!("{owner} {} {target}", e.line)
        })
        .collect()
}

#[test]
fn a_type_is_used_in_each_type_position() {
    for (written, owner) in [
        ("function f(r: Row) {}", "f"),
        ("function f(): Row[] { return []; }", "f"),
        ("function f() { const r: Row | null = null; }", "f"),
        ("function f(x: unknown): x is Row { return true; }", "f"),
        ("function f(x: unknown): asserts x is Row {}", "f"),
        ("function f(x: any) { return x as Row; }", "f"),
        ("function f(x: any) { return x satisfies Row; }", "f"),
        ("function f() { return g<Row>(); }", "f"),
        ("function f() { return new Map<string, Row>(); }", "f"),
        ("function f<T extends Row>() {}", "f"),
        ("const f = (r: Row) => r;", "f"),
        ("const all: Map<string, Row> = make();", "all"),
        ("class C { row!: Row; }", "C"),
        ("class C { m(r: Row) {} }", "C.m"),
        ("abstract class C { abstract m(r: Row): void; }", "C.m"),
        (
            "class C { constructor(private r: Row) {} }",
            "C.constructor",
        ),
        ("class C implements Row {}", "C"),
        ("class C extends Base<Row> {}", "C"),
        ("interface I extends Row {}", "I"),
        ("interface I { row: Row }", "I"),
        ("interface I { m(r: Row): void }", "I.m"),
        ("interface I { new (r: Row): I2 }", "I"),
        ("type A = Row | string;", "A"),
        ("type A = { [K in Row]: K };", "A"),
        ("type A = (r: Row) => void;", "A"),
        ("type A = `x${Row}`;", "A"),
        ("type A<T> = T extends Row ? 1 : 2;", "A"),
        ("type A<T> = T extends (infer Row)[] ? 1 : Row;", "A"),
        ("function f(Row: string, r: Row) {}", "f"),
        ("let r: Row; r = 1;", "r"),
        ("if (x) { const r = x as Row; }", "src/a.tsx"),
    ] {
        let src = format!("interface Row {{}}\n{written}\n");
        assert_eq!(
            type_uses(&src),
            vec![format!("{owner} 2 Row@1")],
            "{written}"
        );
    }
}

#[test]
fn a_type_is_used_through_the_import_that_brings_it() {
    for (import, written, target) in [
        ("import { Row } from './m'", "Row", "Row from ./m#Row"),
        ("import type { Row } from './m'", "Row", "Row from ./m#Row"),
        ("import { type Row as R } from './m'", "R", "R from ./m#Row"),
        ("import type R from './m'", "R", "R from ./m#default"),
        ("import * as ns from './m'", "ns.Row", "Row from ./m#Row"),
        (
            "import type * as ns from './m'",
            "ns.sub.Row<1>",
            "Row from ./m#sub.Row",
        ),
        ("import { ns } from './m'", "ns.Row", "Row from ./m#ns.Row"),
        ("import { V } from './m'", "typeof V", "V from ./m#V"),
        (
            "import { V } from './m'",
            "keyof typeof V.a.b",
            "V from ./m#V.a.b",
        ),
        (
            "import { V } from './m'",
            "(typeof V)[number]",
            "V from ./m#V",
        ),
        ("import * as ns from './m'", "typeof ns.V", "V from ./m#V"),
    ] {
        let src = format!("{import};\nfunction f(r: {written}) {{}}\n");
        assert_eq!(type_uses(&src), vec![format!("f 2 {target}")], "{src}");
    }
}

#[test]
fn a_typeof_and_an_enum_member_name_what_the_file_declares() {
    for (declared, written, target) in [
        ("const V = { a: 1 };", "typeof V.a", "V@1"),
        ("function V() {}", "ReturnType<typeof V>", "V@1"),
        ("class V {}", "typeof V", "V@1"),
        ("enum V { A }", "keyof typeof V", "V@1"),
        ("enum V { A }", "V.A", "V@1"),
        ("const V = 1; type V = string;", "V", "V@1"),
    ] {
        let src = format!("{declared}\nfunction f(r: {written}) {{}}\n");
        assert_eq!(type_uses(&src), vec![format!("f 2 {target}")], "{src}");
    }
}

#[test]
fn a_name_the_file_does_not_bind_or_binds_nearer_is_no_use() {
    for written in [
        "function f<Row>(r: Row): Row { return r; }",
        "class C<Row> { row!: Row; m(r: Row) {} }",
        "interface I<Row> { row: Row }",
        "type A<Row> = Row[];",
        "type A = <Row>(r: Row) => Row;",
        "type A<T> = T extends (infer Row)[] ? Row : never;",
        "type A<T> = { [Row in keyof T]: Row };",
        "function f(r: Promise<string>, p: Package.Row, g: globalThis.Row) {}",
        "function f(V: number, r: typeof V) {}",
        "function f() { const V = 2; let r: typeof V; }",
        "type A = (V: number) => typeof V;",
        "const C = class Row { next?: Row };",
        "class C { V = 1; r: typeof this.V }",
        "function f() { class Row {} { const Row = 1; let r: typeof Row; } }",
        "function f() { class Row {} type A = (Row: number) => typeof Row; }",
        "function f() { class Row {} function g() { if (V) { var Row = 1; } let r: typeof Row; } }",
        "function f() { enum Row { A } for (const Row of []) { let r: typeof Row; } }",
        "function f() { enum Row { A } const g = function Row() { let r: typeof Row; }; }",
        "function f(r: Row.Member) {}",
        "function f(r: { Row: string }) {}",
    ] {
        let src = format!("interface Row {{}}\nconst V = 1;\n{written}\n");
        assert_eq!(type_uses(&src), Vec::<String>::new(), "{written}");
    }
    // A type of the namespace hides the file's, and is a symbol of its own.
    let src = "interface Row {}\nnamespace N { interface Row {} let r: Row; }\n";
    assert_eq!(type_uses(src), ["src/a.tsx 2 Row@2"]);
    // A type of the function hides the file's, and is a symbol of its own.
    let src = "interface Row {}\nfunction f() { type Row = 1; let r: Row; }\n";
    assert_eq!(type_uses(src), ["f 2 Row@2"]);
    // A type of a namespace is no name of the file around it.
    let src = "namespace N { export interface Row {} }\nfunction f(r: Row) {}\n";
    assert_eq!(type_uses(src), Vec::<String>::new());
    assert!(
        extract_typescript(
            "javascript",
            "src/a.js",
            "class Row {}\nclass C extends Row {}\n"
        )
        .expect("an extraction")
        .edges
        .iter()
        .all(|e| e.kind != "uses_type")
    );
}

#[test]
fn a_class_does_not_use_its_base_and_an_owner_has_one_edge_to_a_type() {
    assert_eq!(
        type_uses("class Base {}\nclass C extends Base {}\n"),
        Vec::<String>::new()
    );
    assert_eq!(
        type_uses("interface Row {}\nfunction f(a: Row, b: Row): Row { return a as Row; }\n"),
        vec!["f 2 Row@1"]
    );
    assert_eq!(
        type_uses("interface Row { a: 1 }\ninterface Row { b: 2 }\ntype A = Row;\n"),
        vec!["A 3 Row@1"]
    );
}

#[test]
fn types_of_one_name_are_one_symbol_when_one_scope_declares_them() {
    let lines = |src: &str| -> Vec<u32> {
        let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
        let rows = out.symbols.iter().filter(|s| s.qualified_name == "Row");
        rows.map(|s| s.start_line).collect()
    };
    for (src, declared) in [
        // The file, a namespace, a block and another namespace.
        (
            "interface Row {}\nnamespace N { export interface Row {} }\n{ type Row = 1; }\nnamespace M { export type Row = 2; }\n",
            vec![1, 2, 3, 4],
        ),
        // The blocks of one namespace share what it exports, and nothing else.
        (
            "namespace N { export interface Row { a: 1 } }\nnamespace N { export interface Row { b: 1 } }\n",
            vec![1],
        ),
        (
            "declare namespace N { interface Row { a: 1 } }\ndeclare namespace N { interface Row { b: 1 } }\n",
            vec![1],
        ),
        (
            "namespace N { interface Row { a: 1 } }\nnamespace N { interface Row { b: 1 } }\n",
            vec![1, 2],
        ),
        (
            "declare global { interface Row { a: 1 } }\ndeclare global { interface Row { b: 1 } }\ninterface Row {}\n",
            vec![1, 3],
        ),
        // A class and an interface: the class, wherever it stands.
        ("class Row {}\ninterface Row { a: 1 }\n", vec![1]),
        ("interface Row { a: 1 }\nexport class Row {}\n", vec![2]),
        (
            "interface Row { a: 1 }\nnamespace N { export class Row {} }\n",
            vec![1, 2],
        ),
    ] {
        assert_eq!(lines(src), declared, "{src}");
    }
    // A method the interface alone declares has no code, so no hash of it, unlike the class's own.
    for src in [
        "interface Row { idle(): void }\nclass Row { run() {} }\n",
        "class Row { run() {} }\ninterface Row { idle(): void }\n",
    ] {
        let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
        let hashed = |name: &str| {
            let method = out.symbols.iter().find(|s| s.qualified_name == name);
            !method.expect("a method").body_hash.is_empty()
        };
        assert_eq!(
            (hashed("Row.idle"), hashed("Row.run")),
            (false, true),
            "{src}"
        );
    }
    // Every use links to the class, which has the members and the bases of both.
    let src = "interface Row extends Base { a: number }\nclass Row extends Top { b = 1 }\ntype A = Row | typeof Row;\n";
    assert_eq!(type_uses(src), ["A 3 Row@2", "A 3 Row@2"]);
    let (data, bases) = data_of(src, "Row");
    assert_eq!((data, bases), (names(&["a", "b"]), names(&["Base", "Top"])));
}

fn names(names: &[&str]) -> Vec<String> {
    names.iter().map(|n| n.to_string()).collect()
}

/// Each name the TypeScript file `src` exports with the line of the symbol it is said to be, or the
/// name when no symbol is.
fn exported_rows(src: &str) -> Vec<String> {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let mut found: Vec<String> = out
        .exports
        .iter()
        .filter_map(|e| match e {
            ExtractedExport::Name {
                name,
                original,
                target,
                ..
            } if name != WHOLE_EXPORT => Some(match target {
                Some(row) => format!("{name}@{}", out.symbols[*row].start_line),
                None => format!("{name}={original}"),
            }),
            _ => None,
        })
        .collect();
    found.sort();
    found
}

#[test]
fn an_export_assignment_of_a_namespace_gives_what_it_exports() {
    let ambient = "declare namespace N {\n  type Row = 1;\n  export class Shop {}\n}\ndeclare const N: N.Row;\n";
    assert_eq!(
        exported_rows(&format!("{ambient}export = N;\n")),
        ["Row@2", "Shop@3"]
    );
    let written = "namespace N {\n  type Own = 1;\n  export function total() {}\n  export import Same = M.Row;\n}\nnamespace M { export type Row = 1; }\n";
    assert_eq!(
        exported_rows(&format!("{written}export = N;\n")),
        ["Same@6", "total@3"]
    );
    assert_eq!(
        exported_rows(&format!("{written}export import parse = N.total;\n")),
        ["parse@3"]
    );
    // What the namespace keeps, and namespaces that name each other, give nothing.
    for last in [
        "export import parse = N.Own;",
        "export import parse = N.none;",
        "namespace A { export import x = B.x; }\nnamespace B { export import x = A.x; }\nexport = A;",
    ] {
        assert!(
            exported_rows(&format!("{written}{last}\n")).is_empty(),
            "{last}"
        );
    }
}

#[test]
fn an_exported_name_is_the_files_own_and_no_type_of_a_namespace() {
    let src = "namespace N { export interface Row {} }\nexport interface Row {}\n";
    assert_eq!(exported_rows(src), ["Row@2"]);
    let src = "namespace N { interface Row {} }\ninterface Row {}\nexport { Row as R };\n";
    assert_eq!(exported_rows(src), ["R@2"]);
}

#[test]
fn an_import_by_require_takes_the_module_as_a_whole() {
    for (src, type_only) in [
        ("import X = require('./m');\n", None),
        ("import type X = require('./m');\n", Some(1)),
    ] {
        let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
        let [import] = out.edges.as_slice() else {
            panic!("{src}: {:?}", out.edges);
        };
        assert_eq!(
            (
                import.kind.as_str(),
                import.dst_name.as_str(),
                import.type_only
            ),
            ("imports", WHOLE_MODULE, type_only)
        );
        assert_eq!(import.hint.as_deref(), Some("./m"));
        assert_eq!(import.local.as_deref(), Some("X"));
    }
}

/// The members the type `name` of a file declares as data, and the types it extends.
fn data_of(src: &str, name: &str) -> (Vec<String>, Vec<String>) {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let symbol = out
        .symbols
        .into_iter()
        .find(|s| s.qualified_name == name)
        .expect("a type");
    (
        symbol.data.unwrap_or_default(),
        symbol.bases.unwrap_or_default(),
    )
}

#[test]
fn a_type_lists_the_members_that_hold_no_function() {
    let types = "type Run = () => void;\ntype Id = string | number;\ntype Loop = Loop[] | Id;\n\
        interface Called { (): void }\ninterface Both extends Called { a: 1 }\nenum Color { Red }\nclass Shop {}\n";
    for (written, held) in [
        ("number", true),
        ("'on' | 'off' | null", true),
        ("string[]", true),
        ("readonly [Run, Run]", true),
        ("{ a: Run }", true),
        ("Id", true),
        ("Loop", true),
        ("Color", true),
        ("Shop", true),
        ("Map<string, Run>", true),
        ("any", false),
        ("unknown", false),
        ("object", false),
        ("{}", false),
        ("{ (): void }", false),
        ("() => void", false),
        ("Run", false),
        ("string | Run", false),
        ("Called", false),
        ("Both", false),
        ("Imported", false),
        ("Set<string>", false),
        ("Shop['run']", false),
        ("T", false),
    ] {
        let expected: Vec<&str> = if held { vec!["m"] } else { vec![] };
        for declared in [
            format!("interface Row<T> {{ m: {written}; run(): void }}"),
            format!("type Row<T> = {{ m?: {written} }}"),
            format!("class Row<T> {{ m: {written}; run() {{}} }}"),
            format!("class Row<T> {{ constructor(readonly m: {written}, other: number) {{}} }}"),
        ] {
            let src = format!("import {{ Imported, Set }} from './b';\n{types}{declared}\n");
            assert_eq!(data_of(&src, "Row").0, expected, "{declared}");
        }
    }
    let values = "class Row { a = 1; b = 'x'; c = []; d = new Map(); e = null; f = make(); g = () => {}; h = new Function(); }";
    assert_eq!(data_of(values, "Row").0, ["a", "b", "c", "d"]);
    assert_eq!(
        data_of("enum Color { Red, Blue = 2 }", "Color").0,
        ["Red", "Blue"]
    );
    assert_eq!(
        data_of("interface Row extends A, B<string>, ns.C { a: 1 }", "Row"),
        (
            vec!["a".to_string()],
            vec!["A".to_string(), "B".to_string(), String::new()]
        )
    );
}

#[test]
fn a_getter_is_marked_when_its_body_lists_its_setter() {
    for (body, expected) in [
        ("get v() { return 1; } set v(x) {}", vec!["get v()"]),
        ("set v(x) {} get v() { return 1; }", vec!["get v()"]),
        ("get v() { return 1; }", vec![]),
        ("get v() { return 1; } static set v(x) {}", vec![]),
        (
            "static get v() { return 1; } static set v(x) {}",
            vec!["static get v()"],
        ),
        ("get v() { return 1; } set w(x) {}", vec![]),
        ("get() {} set() {}", vec![]),
    ] {
        let src = format!("class Row {{ {body} }}\n");
        let out = extract_typescript("typescript", "src/a.ts", &src).expect("an extraction");
        let marked: Vec<&str> = out
            .symbols
            .iter()
            .filter(|s| s.getter == Some(1))
            .map(|s| s.signature.as_str())
            .collect();
        assert_eq!(marked, expected, "{body}");
    }
}

/// The default each call's holder is given, by the call's name: `<rule> <default> <how it is bound>`.
fn held(src: &str) -> Vec<String> {
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    out.edges
        .iter()
        .filter_map(|e| Some((e, e.held.as_ref()?)))
        .map(|(e, h)| {
            let bound = h.value.bound.as_deref().unwrap_or("-");
            format!("{} {} {} {bound}", e.dst_name, h.rule, h.value.dst_name)
        })
        .collect()
}

#[test]
fn a_call_of_a_holder_keeps_the_default_the_file_gives_it() {
    for (src, expected) in [
        (
            "function f(run = fn) { run(); }",
            vec!["run parameter fn -"],
        ),
        (
            "function f(run: () => void = (fn as F)) { (run)(); }",
            vec!["run parameter fn -"],
        ),
        (
            "function f(run = fn) { return () => run(); }",
            vec!["run parameter fn -"],
        ),
        (
            "import { a as b } from './b'; function f(run = b) { run(); }",
            vec!["run parameter a import"],
        ),
        (
            "const { b } = require('./b'); function f(run = b) { run(); }",
            vec!["run parameter b loaded-variable"],
        ),
        (
            "class A { run = fn; go() { this.run(); } }",
            vec!["run member fn -"],
        ),
        (
            "class A { static run = fn; static go() { this.run(); } }",
            vec!["run member fn -"],
        ),
        (
            "class A { constructor(private readonly run: typeof fn = fn) {} go() { this.run(); } }",
            vec!["run member fn -"],
        ),
        // No default, a type alone, and a default that is no name.
        ("function f(run: typeof fn) { run(); }", vec![]),
        ("class A { run: typeof fn; go() { this.run(); } }", vec![]),
        (
            "class A { constructor(run = fn) {} go() { this.run(); } }",
            vec![],
        ),
        ("function f(run = make()) { run(); }", vec![]),
        // Given another value, hidden by a nearer name, or read from a pattern.
        ("function f(run = fn) { run = other; run(); }", vec![]),
        ("function f(run = fn) { [run] = list; run(); }", vec![]),
        ("function f(run = fn) { ({ run } = o); run(); }", vec![]),
        (
            "function f(run = fn) { { const run = other; run(); } }",
            vec![],
        ),
        ("function f([run] = fn) { run(); }", vec![]),
        // The class's own, and not the object's; a method; another object; what a promise gives.
        ("class A { static run = fn; go() { this.run(); } }", vec![]),
        (
            "class A { run = fn; run() {} go() { this.run(); } }",
            vec![],
        ),
        ("class A { run = fn; go(a: A) { a.run(); } }", vec![]),
        ("async function f(run = fn) { (await run)(); }", vec![]),
    ] {
        assert_eq!(held(src), expected, "{src}");
    }
}

/// Each `references` edge whose target the file's own rules prove, as `source target`.
fn function_values(src: &str) -> Vec<String> {
    let out = extract_typescript("tsx", "src/a.tsx", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| e.kind == "references")
        .filter_map(|e| Some((e.src, e.target?)))
        .map(|(from, to)| {
            let name = |row: usize| out.symbols[row].qualified_name.as_str();
            format!("{} {}", name(from), name(to))
        })
        .collect()
}

#[test]
fn a_nested_function_is_used_where_its_name_is_read_not_where_it_is_hidden_or_called() {
    let src = "function f() { function g() {} use(g); use(g); return () => g; }
function called() { function g() {} return g(); }
function hidden() { function g(g) { return g; } return (g) => g; }
function again() { const tick = () => { setTimeout(tick); }; }
";
    assert_eq!(
        function_values(src),
        vec!["f g", "function at line 1 g"],
        "one edge from each reader, none for a call, a parameter or the function itself"
    );
}

#[test]
fn a_function_in_a_value_position_is_used_by_the_symbol_that_owns_it() {
    let src = "function f(on = { start() {} }) {
  x.stop = () => 1;
  (function run() {})();
  return <A items={[function item() {}]} go={() => ({ deep() {} })} />;
}
class C { table = { cell: () => 1 }; go = () => 1; }
export default { fetch() {} };
const file = { row: () => 1 };
";
    assert_eq!(
        function_values(src),
        vec![
            "f start",
            "f stop",
            "f item",
            "callback of `go` deep",
            "src/a.tsx fetch"
        ],
        "a callee, a class's field and a file's variable are other rules'"
    );
}

#[test]
fn a_member_of_a_literal_a_local_holds_is_used_where_the_local_is_read() {
    let src = "function f(k) { const h = { a: () => 1, ...{ b() {} } }; h[k](); }
function g() { const h = { a: () => 1 }; { const h = 1; use(h); } }
function k(c) { const pick = c || function late() {}; pick(); }
";
    assert_eq!(function_values(src), vec!["f a", "f b", "k late"]);
}

/// What the uses of a module's name read of it: each export by its name, `*` for any of them.
fn module_reads(src: &str) -> Vec<String> {
    let src = format!("import * as m from './m';\nimport {{ given }} from './given';\n{src}\n");
    let out = extract_typescript("tsx", "src/a.tsx", &src).expect("an extraction");
    let read = |e: &&ExtractedEdge| {
        e.kind == "reads_module" || e.kind == "references" && e.bound.as_deref() == Some("import")
    };
    out.edges
        .iter()
        .filter(read)
        .map(|e| {
            let module = e.hint.as_deref().unwrap_or("-");
            let any = if e.kind == "reads_module" {
                "any of "
            } else {
                ""
            };
            format!("{any}{} {module}", e.dst_name)
        })
        .collect()
}

#[test]
fn a_module_read_by_a_computed_key_or_as_a_whole_may_use_any_export() {
    for src in [
        "m[key];",
        "(m as any)[key]();",
        "function f(key) { return m[key]; }",
        "Object.values(m);",
        "const all = [m];",
        "const { a, ...rest } = m;",
        "const { [key]: one } = m;",
        "const again = m; again[key];",
        "const copy = { ...m }; copy[key];",
        "const copy = { ...m }; use(copy);",
        "export const copy = { ...m };",
        "use({ ...m });",
    ] {
        let found = module_reads(src);
        assert!(
            found.contains(&"any of * ./m".to_string()),
            "{src}: {found:?}"
        );
    }
    assert_eq!(module_reads("given[key];"), vec!["any of given ./given"]);
}

#[test]
fn a_module_read_by_names_uses_those_exports_alone() {
    for (src, names) in [
        ("const { a, b: c, d = 1, 'e': f } = m;", "a b d e"),
        ("function g() { const { a } = m; }", "a"),
        ("let a; ({ a } = m);", "a"),
        ("function g({ a } = m) {}", "a"),
        ("(m as any).a;", "a"),
        ("const again = m; const { a } = again;", "a"),
        ("const copy = { ...m }; copy.a(); copy['b'];", "a b"),
        ("const copy = { ...m }; function g(copy) { copy[key]; }", ""),
        ("function g(m) { m[key]; const { a } = m; }", ""),
        (
            "typeof m; m.a = 1; type T = typeof m; if (m === other) {}",
            "",
        ),
        ("if (m) {} m ? 1 : 2;", ""),
        ("given.a; use(given); const { a } = given;", ""),
        ("export { m }; export default m;", ""),
    ] {
        let expected: Vec<String> = names
            .split_whitespace()
            .map(|name| format!("{name} ./m"))
            .collect();
        assert_eq!(module_reads(src), expected, "{src}");
    }
}

#[test]
fn a_member_named_as_a_modifier_is_a_member_and_loses_none_after_it() {
    for name in ["abstract", "accessor", "private", "protected", "public"] {
        for member in [
            format!("{name}() {{ return 1; }}"),
            format!("{name}<T>(x: T): T {{ return x; }}"),
            format!("async {name}() {{}}"),
        ] {
            let src = format!("class A {{\n  {member}\n  after() {{}}\n}}\n");
            let found = symbols("typescript", &src);
            for method in [name, "after"] {
                let start = format!("method A.{method} ");
                assert!(
                    found.iter().any(|s| s.starts_with(&start)),
                    "{src}: {found:?}"
                );
            }
        }
        let field = format!("class A {{\n  {name} = 1;\n  after() {{}}\n}}\n");
        let found = symbols("typescript", &field);
        assert!(
            found.contains(&format!("field A.{name} 2-2")),
            "{field}: {found:?}"
        );
    }
    // A modifier stays one, and a file with another error keeps its text.
    let src = "abstract class A {\n  abstract abstract(): void;\n  private b() {}\n}\n";
    let found = symbols("typescript", src);
    assert_eq!(found[2..], ["method A.abstract 2-2", "method A.b 3-3"]);
}

#[test]
fn a_member_of_a_class_with_no_body_has_no_hash_of_code() {
    let src = "declare class A { one(): void; two(): void }
class B { three?(): void; four(): void; four(x?: number) {} five() {} }
abstract class C { abstract six(): void }
interface D { seven(): void }
";
    let out = extract_typescript("typescript", "src/a.ts", src).expect("an extraction");
    let bare: Vec<&str> = out
        .symbols
        .iter()
        .filter(|s| s.body_hash.is_empty())
        .map(|s| s.qualified_name.as_str())
        .collect();
    assert_eq!(bare, vec!["A.one", "A.two", "B.three"]);
}
