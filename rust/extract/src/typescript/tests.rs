use super::extract_typescript;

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

/// The names the file's functions reference by value, as `reader name`, in order.
fn value_reads(language: &str, src: &str) -> Vec<String> {
    let out = extract_typescript(language, "src/a.ts", src).expect("an extraction");
    out.edges
        .iter()
        .filter(|e| e.kind == "references")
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
