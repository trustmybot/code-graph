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
        (child, "spawn('node', args)"),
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

/// Each name the file at `path` exports of its own, as `name=original`, sorted.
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
            crate::contract::ExtractedExport::Name {
                name,
                original,
                source: None,
            } => Some(format!("{name}={original}")),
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
