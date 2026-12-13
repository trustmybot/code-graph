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
