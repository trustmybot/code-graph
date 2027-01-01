//! Type-based resolution for Java. javac makes the edges of
//! the graph's calls. code-graph carries a small adapter, src/languages/java/javac_links.java, that
//! uses only the JDK's compiler API, and runs it with the user's own `java` in its source-file mode:
//! the same file, run the same way, so both halves get the same answer. The repo's files are written
//! to a scratch folder; javac reads no class path, runs no annotation processor and downloads
//! nothing. For each call the built-in parser found, the declaration javac names is:
//! - resolved, when it is in the repo and one node fits it by place: in its file, of its name, over
//!   its lines; when two fit, the one that starts on its first line;
//!   A construction goes to its class and, when a file writes it, to the constructor it runs;
//! - external, when javac reads it from outside the repo: the JDK;
//! - unresolved, otherwise.
//!
//! The JDK is the user's, as the find order finds its `java`: code-graph installs a tool, never a
//! language, so Java needs no helper of code-graph's own and none is built or kept.
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use crate::contract::{
    AccessAnswer, Answered, BuiltWith, FoundCopy, LanguageTool, LeftOut, MayEdgeGroup, Opened,
    OpenedTool, ProgramCopy, ToolAnswer, ToolCall, ToolCopy, ToolField, ToolInput, ToolNode,
    ToolSink, UnresolvedReason,
};
use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, at_least, join, version_numbers};
use crate::marked::{Lost, failed_answer, run_marked};
use crate::scratch::ScratchPlace;
use crate::spawn::command_in;

/// The adapter javac runs, the very file the TypeScript adapter runs.
pub const ADAPTER: &str = include_str!("../../../src/languages/java/javac_links.java");

/// The file name the adapter is run from: `java` runs a source file by its name.
const ADAPTER_FILE: &str = "javac_links.java";

/// A module declaration's file, which javac is not given: every file is read in the unnamed module.
pub const MODULE_DECLARATION: &str = "module-info.java";

/// The label of a may edge to an override that may run instead of the call's static target.
pub const OVERRIDE_RULE: &str = "override";

/// The program type-based resolution for Java runs: the user's JDK's `java`.
pub const JAVA: &str = "java";

/// The lowest JDK code-graph supports: `java` runs a source file from JDK 11 (JEP 330).
pub const LOWEST_JDK: &str = "11";

/// A declaration in the repo: its file, its simple name, and its first and last lines.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Declaration {
    pub file: String,
    pub name: String,
    pub start: u32,
    pub end: u32,
}

/// What javac names for one call: a declaration in the repo, one outside it, or why neither.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct AdapterAnswer {
    pub repo: Option<Declaration>,
    /// Beside the class a construction names, the constructor it runs, when a file writes it.
    #[serde(default)]
    pub constructor: Option<Declaration>,
    pub external: Option<String>,
    pub unresolved: Option<String>,
    pub reason: Option<UnresolvedReason>,
}

/// The adapter's answer for one call; see javac_links.java.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct AdapterCall {
    pub file: String,
    pub pos: u32,
    pub line: u32,
    pub name: String,
    pub callee: String,
    pub answer: AdapterAnswer,
    /// The repo's methods that may run instead of the one javac names: dispatch to an override.
    #[serde(default)]
    pub may: Option<Vec<Declaration>>,
    /// What the adapter failed with at this call.
    #[serde(default)]
    pub error: Option<String>,
}

/// A constant of the repo: its file, its type as the graph names it, and its own name.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Constant {
    pub file: String,
    pub holder: String,
    pub name: String,
}

/// What javac proves a name to mean, by where it is written: a type or a constant of the repo.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct NameAnswer {
    pub pos: u32,
    #[serde(rename = "type")]
    pub type_named: Option<Declaration>,
    pub constant: Option<Constant>,
}

/// One line of the adapter's output; see javac_links.java.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct AdapterLine {
    file: Option<String>,
    calls: Vec<AdapterCall>,
    names: Vec<NameAnswer>,
    lost: Option<String>,
    may: Option<String>,
    error: String,
    failed: Option<String>,
    end: Option<serde::de::IgnoredAny>,
}

/// The adapter's answers: its answer for each call, what it proves the names of each file to mean, and
/// what javac or the adapter failed at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AdapterOutput {
    pub calls: Vec<AdapterCall>,
    pub names: HashMap<String, Vec<NameAnswer>>,
    pub lost: Lost,
}

/// Reads the adapter's lines. A run that answered no file and failed is an error.
fn output_of(lines: Vec<AdapterLine>, ended: Option<String>) -> Result<AdapterOutput, String> {
    let mut out = AdapterOutput::default();
    let mut whole = false;
    let mut failed = None;
    for line in lines {
        whole |= line.end.is_some();
        failed = failed.or(line.failed);
        if let Some(at) = line.may {
            out.lost.may.push((at, line.error));
        } else if let Some(file) = line.file {
            match line.lost {
                Some(error) => {
                    out.lost.files.insert(file, error);
                }
                None => {
                    out.names.insert(file.clone(), line.names);
                    out.lost.answered.insert(file);
                    out.calls.extend(line.calls);
                }
            }
        }
    }
    if !whole {
        let why = failed.or(ended);
        out.lost.ended = Some(why.unwrap_or_else(|| "it ended with no last line".to_string()));
    }
    if let Some(why) = out.lost.everything() {
        return Err(format!("the javac adapter failed: {why}"));
    }
    Ok(out)
}

/// Whether a `java -version` report is at or above the lowest JDK code-graph supports: its first
/// `version "<n>…"`, where a JDK before 9 numbered itself `1.<feature>`.
pub fn supported_jdk(report: &str) -> bool {
    let Some(version) = version_in(report) else {
        return false;
    };
    let numbers = version_numbers(&version);
    let feature = if numbers.first() == Some(&1) {
        &numbers[1..]
    } else {
        &numbers[..]
    };
    at_least(feature, &version_numbers(LOWEST_JDK))
}

/// The first `version "<digits>(.<digits>)*` of a report, at a word's start, as the TypeScript
/// pattern /\bversion "(\d+(?:\.\d+)*)/ finds it.
fn version_in(report: &str) -> Option<String> {
    const WORD: &str = "version \"";
    let word_char = |c: char| c.is_ascii_alphanumeric() || c == '_';
    for (at, _) in report.match_indices(WORD) {
        if report[..at].chars().next_back().is_some_and(word_char) {
            continue;
        }
        let rest = &report[at + WORD.len()..];
        let mut end = 0;
        let bytes = rest.as_bytes();
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        if end == 0 {
            continue;
        }
        while end + 1 < bytes.len() && bytes[end] == b'.' && bytes[end + 1].is_ascii_digit() {
            end += 1;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
        }
        return Some(rest[..end].to_string());
    }
    None
}

/// Writes Java files, but a module declaration, under `folder`.
fn write_files(folder: &Path, files: &[(String, String)]) -> std::io::Result<()> {
    std::fs::create_dir_all(folder)?;
    for (rel, text) in files {
        let base = rel.rsplit('/').next().unwrap_or(rel);
        if !rel.ends_with(".java") || base == MODULE_DECLARATION {
            continue;
        }
        let file = Path::new(&join(&[&folder.to_string_lossy(), rel])).to_path_buf();
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&file, text)?;
    }
    Ok(())
}

/// Writes the repo's Java files, those left out apart, and the adapter under `scratch`, runs it and
/// reads its answer.
fn run_in(
    scratch: &Path,
    files: &[(String, String)],
    left_out: &[(String, String)],
    program: &str,
    env: &ProcessEnv,
) -> Result<AdapterOutput, String> {
    let io = |error: std::io::Error| error.to_string();
    let repo = scratch.join("repo");
    write_files(&repo, files).map_err(io)?;
    // The class path: an empty folder.
    let classes = scratch.join("classes");
    std::fs::create_dir(&classes).map_err(io)?;
    let adapter = scratch.join("adapter");
    std::fs::create_dir(&adapter).map_err(io)?;
    std::fs::write(adapter.join(ADAPTER_FILE), ADAPTER).map_err(io)?;
    let mut command = command_in(env, program, &adapter);
    command
        .arg(adapter.join(ADAPTER_FILE))
        .arg(&repo)
        .arg(&classes);
    if !left_out.is_empty() {
        let apart = scratch.join("left-out");
        write_files(&apart, left_out).map_err(io)?;
        command.arg(&apart);
    }
    let heard =
        run_marked(command, program).map_err(|why| format!("the javac adapter failed: {why}"))?;
    output_of(heard.lines, heard.ended)
}

/// Runs the adapter on the repo's Java files, written to a scratch folder, and returns its answer.
/// `left_out` are those javac is not given, which the adapter reads the declared names of.
pub fn run_adapter(
    files: &[(String, String)],
    left_out: &[(String, String)],
    program: &str,
    place: &ScratchPlace,
) -> Result<AdapterOutput, String> {
    let scratch = place.make()?;
    run_in(scratch.path(), files, left_out, program, place.env())
}

/// A node of one file, by its index among all the input's nodes.
#[derive(Clone, Copy)]
struct Place<'a> {
    index: usize,
    name: &'a str,
    start: u32,
    end: u32,
}

/// The node a declaration in the repo is, by place: of its name, in its file, over its lines; when
/// two fit, the one that starts on its first line, then the one over its very lines; or none.
fn node_of(nodes: &[Place], decl: &Declaration) -> Option<usize> {
    let fit: Vec<&Place> = nodes
        .iter()
        .filter(|n| n.name == decl.name && n.start <= decl.end && n.end >= decl.start)
        .collect();
    if fit.len() == 1 {
        return Some(fit[0].index);
    }
    let same_start: Vec<&&Place> = fit.iter().filter(|n| n.start == decl.start).collect();
    if same_start.len() == 1 {
        return Some(same_start[0].index);
    }
    // A class and its constructor have one name, and may start on one line.
    let same_lines: Vec<&&&Place> = same_start.iter().filter(|n| n.end == decl.end).collect();
    (same_lines.len() == 1).then(|| same_lines[0].index)
}

/// The nodes of each file.
fn places_by_file(nodes: &[ToolNode]) -> HashMap<&str, Vec<Place<'_>>> {
    let mut by_file: HashMap<&str, Vec<Place>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        by_file.entry(node.path.as_str()).or_default().push(Place {
            index,
            name: &node.name,
            start: node.start,
            end: node.end,
        });
    }
    by_file
}

/// The answers for the graph's reads of a constant and uses of a type, one for each, in order: the one
/// constant, or the one type in `accessors`, that javac proves it to mean. Both are empty when javac
/// proves none or the node is not told apart.
fn answer_names(
    nodes: &[ToolNode],
    fields: &[ToolField],
    asked: &[ToolCall],
    out: &AdapterOutput,
) -> Vec<AccessAnswer> {
    let by_file = places_by_file(nodes);
    let mut constants: HashMap<(&str, &str, &str), Vec<usize>> = HashMap::new();
    for (index, f) in fields.iter().enumerate() {
        let key = (f.path.as_str(), f.holder.as_str(), f.name.as_str());
        constants.entry(key).or_default().push(index);
    }
    let mut named: HashMap<(&str, u32), &NameAnswer> = HashMap::new();
    for (file, names) in &out.names {
        named.extend(names.iter().map(|name| ((file.as_str(), name.pos), name)));
    }
    asked
        .iter()
        .map(|name| {
            let answer = named.get(&(name.path.as_str(), name.pos));
            let node = answer
                .and_then(|a| a.type_named.as_ref())
                .and_then(|decl| node_of(by_file.get(decl.file.as_str())?, decl));
            let field = answer.and_then(|a| a.constant.as_ref()).and_then(|c| {
                let key = (c.file.as_str(), c.holder.as_str(), c.name.as_str());
                match constants.get(&key).map(Vec::as_slice) {
                    Some([one]) => Some(*one),
                    _ => None,
                }
            });
            AccessAnswer {
                fields: field.into_iter().collect(),
                accessors: node.into_iter().collect(),
                methods: Vec::new(),
            }
        })
        .collect()
}

/// The answers for the graph's calls, one per call, in order.
pub fn answer_calls(
    nodes: &[ToolNode],
    calls: &[ToolCall],
    out: &AdapterOutput,
) -> Vec<ToolAnswer> {
    let by_file = places_by_file(nodes);
    // A later answer at one place, of one name, stands, as a later `Map.set` does.
    let mut by_place: HashMap<(&str, u32, &str), &AdapterCall> = HashMap::new();
    for c in &out.calls {
        by_place.insert((c.file.as_str(), c.pos, c.name.as_str()), c);
    }
    let node_at = |decl: &Declaration| -> Option<usize> {
        by_file
            .get(decl.file.as_str())
            .and_then(|places| node_of(places, decl))
    };
    // The call's may edges: each override that has a node, once, never the call's own must-edge node.
    let may_of = |c: &AdapterCall, must: Option<usize>| -> Vec<MayEdgeGroup> {
        let mut seen: Vec<Option<usize>> = Vec::new();
        for decl in c.may.iter().flatten() {
            let node = node_at(decl);
            if !seen.contains(&node) {
                seen.push(node);
            }
        }
        let nodes: Vec<usize> = seen
            .into_iter()
            .flatten()
            .filter(|n| Some(*n) != must)
            .collect();
        if nodes.is_empty() {
            return Vec::new();
        }
        vec![MayEdgeGroup {
            rule: OVERRIDE_RULE.to_string(),
            nodes,
        }]
    };
    let unresolved = || ToolAnswer::Unresolved {
        reason: None,
        may: Vec::new(),
    };
    // A call keeps its state: an external one stays external with its may edges, and an unresolved
    // one has none.
    let answer_of = |c: &AdapterCall| -> ToolAnswer {
        if c.answer.external.is_some() {
            return ToolAnswer::External {
                may: may_of(c, None),
            };
        }
        let Some(repo) = &c.answer.repo else {
            return ToolAnswer::Unresolved {
                reason: c.answer.reason,
                may: Vec::new(),
            };
        };
        match node_at(repo) {
            None => unresolved(),
            Some(node) => {
                // The constructor is a further end of the one call.
                let constructor = c.answer.constructor.as_ref().and_then(node_at);
                let nodes = std::iter::once(node).chain(constructor.filter(|n| *n != node));
                ToolAnswer::Resolved {
                    nodes: nodes.collect(),
                    may: may_of(c, Some(node)),
                }
            }
        }
    };
    calls
        .iter()
        .map(|call| {
            by_place
                .get(&(call.path.as_str(), call.pos, call.name.as_str()))
                .map(|c| answer_of(c))
                .unwrap_or_else(|| {
                    if out.lost.holds(&call.path) {
                        failed_answer()
                    } else {
                        unresolved()
                    }
                })
        })
        .collect()
}

/// javac, the type-based tool for Java.
pub struct JavacTool {
    copy: ToolCopy,
}

/// javac opened with the `java` the find order found.
struct OpenedJavac {
    program: String,
    scratch: ScratchPlace,
}

impl OpenedTool for OpenedJavac {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        self.answer_beside(input, &|| Ok(Vec::new()), sink)
    }

    fn answer_beside(
        &self,
        input: &ToolInput,
        left_out: &LeftOut,
        sink: &mut dyn ToolSink,
    ) -> Result<Answered, String> {
        let out = run_adapter(&input.files, &left_out()?, &self.program, &self.scratch)?;
        let failed = out.calls.iter().filter_map(|c| {
            let error = c.error.as_deref()?;
            Some(((c.file.as_str(), c.pos, c.name.as_str()), error))
        });
        if let Some(note) = out.lost.note(input, &failed.collect()) {
            sink.note(&note);
        }
        if let (Some(fields), Some(accesses)) = (&input.fields, &input.accesses) {
            sink.accessed(answer_names(&input.nodes, fields, accesses, &out));
        }
        Ok(Answered::Answers(answer_calls(
            &input.nodes,
            &input.calls,
            &out,
        )))
    }
}

impl LanguageTool for JavacTool {
    fn name(&self) -> &str {
        "javac"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        match ScratchPlace::open(places, Some(repo_dir)) {
            Ok(scratch) => Opened::Tool(Box::new(OpenedJavac {
                program: found.path.clone(),
                scratch,
            })),
            Err(why) => Opened::Unavailable(why),
        }
    }

    /// javac reads no class path, so its answers rest on no installed package.
    fn built_with(&self, _: &Path, _: &[String], _: &FoundCopy, _: &CopyPlaces) -> BuiltWith {
        BuiltWith {
            packages: String::new(),
        }
    }
}

/// javac, the type-based tool for Java: the user's JDK, never a copy of code-graph's.
pub static JAVAC_TOOL: LazyLock<JavacTool> = LazyLock::new(|| JavacTool {
    copy: ToolCopy::Program(ProgramCopy {
        program: JAVA.to_string(),
        what: "a JDK".to_string(),
        version_args: vec!["-version".to_string()],
        env: Vec::new(),
        // The JDK reports its version on standard error.
        report: Box::new(|output| {
            format!("{}{}", output.stdout, output.stderr)
                .trim()
                .to_string()
        }),
        lowest: format!("JDK {LOWEST_JDK}"),
        supported: Box::new(supported_jdk),
        user_places: None,
        program_installs: false,
        release: None,
    }),
});

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_jdks_start_at_11() {
        assert!(supported_jdk(r#"openjdk version "11.0.2" 2019-01-15"#));
        assert!(supported_jdk(
            r#"openjdk version "21.0.13.1" 2026-11-17 LTS"#
        ));
        assert!(!supported_jdk(r#"java version "1.8.0_202""#));
        assert!(!supported_jdk(r#"openjdk version "10.0.2" 2018-07-17"#));
        assert!(!supported_jdk("no version here"));
        assert!(!supported_jdk(r#"subversion "12""#));
    }

    fn node(path: &str, name: &str, start: u32, end: u32) -> ToolNode {
        ToolNode {
            path: path.into(),
            name: name.into(),
            start,
            end,
        }
    }

    fn decl(file: &str, name: &str, start: u32, end: u32) -> Declaration {
        Declaration {
            file: file.into(),
            name: name.into(),
            start,
            end,
        }
    }

    fn call(
        file: &str,
        pos: u32,
        name: &str,
        answer: AdapterAnswer,
        may: Option<Vec<Declaration>>,
    ) -> AdapterCall {
        AdapterCall {
            file: file.into(),
            pos,
            line: 1,
            name: name.into(),
            callee: "name".into(),
            answer,
            may,
            error: None,
        }
    }

    #[test]
    fn calls_map_to_nodes_by_place_with_their_may_edges() {
        let nodes = vec![
            node("A.java", "run", 2, 5),
            node("A.java", "run", 3, 3),
            node("B.java", "step", 2, 2),
            node("C.java", "step", 4, 4),
        ];
        let calls = vec![
            ToolCall {
                path: "M.java".into(),
                pos: 10,
                name: "run".into(),
                in_macro: false,
                read: false,
            },
            ToolCall {
                path: "M.java".into(),
                pos: 20,
                name: "step".into(),
                in_macro: false,
                read: false,
            },
            ToolCall {
                path: "M.java".into(),
                pos: 30,
                name: "println".into(),
                in_macro: false,
                read: false,
            },
            ToolCall {
                path: "M.java".into(),
                pos: 40,
                name: "gone".into(),
                in_macro: false,
                read: false,
            },
        ];
        let out = AdapterOutput {
            calls: vec![
                call(
                    "M.java",
                    10,
                    "run",
                    AdapterAnswer {
                        repo: Some(decl("A.java", "run", 3, 3)),
                        ..Default::default()
                    },
                    None,
                ),
                call(
                    "M.java",
                    20,
                    "step",
                    AdapterAnswer {
                        repo: Some(decl("B.java", "step", 2, 2)),
                        ..Default::default()
                    },
                    Some(vec![
                        decl("B.java", "step", 2, 2),
                        decl("C.java", "step", 4, 4),
                        decl("C.java", "step", 4, 4),
                    ]),
                ),
                call(
                    "M.java",
                    30,
                    "println",
                    AdapterAnswer {
                        external: Some("java.io.PrintStream.println".into()),
                        ..Default::default()
                    },
                    None,
                ),
            ],
            ..AdapterOutput::default()
        };
        let answers = answer_calls(&nodes, &calls, &out);
        let json: Vec<String> = answers
            .iter()
            .map(|a| serde_json::to_string(a).unwrap())
            .collect();
        assert_eq!(
            json,
            [
                r#"{"nodes":[1]}"#,
                r#"{"nodes":[2],"may":[{"rule":"override","nodes":[3]}]}"#,
                r#"{"state":"external"}"#,
                r#"{"state":"unresolved"}"#,
            ]
        );
    }

    fn read(lines: &[&str], ended: Option<&str>) -> Result<AdapterOutput, String> {
        let lines = lines.iter().map(|l| serde_json::from_str(l).unwrap());
        output_of(lines.collect(), ended.map(str::to_string))
    }

    #[test]
    fn a_lost_place_a_lost_file_and_an_early_end_cost_only_what_was_not_answered() {
        const A: &str = r#"{"file":"A.java","calls":[{"file":"A.java","pos":1,"line":1,"name":"f","callee":"name","answer":{"external":"X.f"}},{"file":"A.java","pos":5,"line":1,"name":"g","callee":"name","answer":{"unresolved":"the adapter failed at the call","reason":"tool-error"},"error":"boom"}]}"#;
        let at = |path: &str, pos: u32, name: &str| ToolCall {
            path: path.into(),
            pos,
            name: name.into(),
            in_macro: false,
            read: false,
        };
        let calls = [
            at("A.java", 1, "f"),
            at("A.java", 5, "g"),
            at("B.java", 1, "f"),
            at("C.java", 1, "f"),
        ];
        let answers = |out: &AdapterOutput| -> Vec<String> {
            answer_calls(&[], &calls, out)
                .iter()
                .map(|a| serde_json::to_string(a).unwrap())
                .collect()
        };
        const EXTERNAL: &str = r#"{"state":"external"}"#;
        const FAILED: &str = r#"{"state":"unresolved","reason":"tool-error"}"#;
        const NONE: &str = r#"{"state":"unresolved"}"#;
        let lost = r#"{"file":"B.java","lost":"StackOverflowError"}"#;
        let whole = read(&[A, lost, r#"{"end":{"java":"21"}}"#], None).unwrap();
        assert_eq!(answers(&whole), [EXTERNAL, FAILED, FAILED, NONE]);
        let cut = read(&[A, r#"{"failed":"OutOfMemoryError"}"#], Some("warnings")).unwrap();
        assert_eq!(answers(&cut), [EXTERNAL, FAILED, FAILED, FAILED]);
        assert_eq!(cut.lost.ended.as_deref(), Some("OutOfMemoryError"));
        assert_eq!(
            read(&[lost], Some("no memory")).unwrap_err(),
            "the javac adapter failed: no memory"
        );
    }

    #[test]
    fn javac_is_the_users_jdk_never_installed() {
        let ToolCopy::Program(copy) = JAVAC_TOOL.copy() else {
            panic!("javac is a program");
        };
        assert_eq!(copy.program, "java");
        assert!(!copy.program_installs);
        assert_eq!(JAVAC_TOOL.name(), "javac");
    }
}
