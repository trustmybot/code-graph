//! Type-based resolution for Java: the twin of src/languages/java/tool.ts. javac makes the edges of
//! the graph's calls. code-graph carries a small adapter, src/languages/java/javac_links.java, that
//! uses only the JDK's compiler API, and runs it with the user's own `java` in its source-file mode:
//! the same file, run the same way, so both halves get the same answer. The repo's files are written
//! to a scratch folder; javac reads no class path, runs no annotation processor and downloads
//! nothing. For each call the built-in parser found, the declaration javac names is:
//! - resolved, when it is in the repo and one node fits it by place: in its file, of its name, over
//!   its lines; when two fit, the one that starts on its first line;
//! - external, when javac reads it from outside the repo: the JDK;
//! - unresolved, otherwise.
//!
//! The JDK is the user's, as the find order finds its `java`: code-graph installs a tool, never a
//! language, so Java needs no helper of code-graph's own and none is built or kept.
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::LazyLock;

use crate::contract::{
    Answered, BuiltWith, FoundCopy, LanguageTool, MayEdgeGroup, Opened, OpenedTool, ProgramCopy,
    ToolAnswer, ToolCopy, ToolInput, ToolNode, ToolSink,
};
use crate::kit::{CopyPlaces, at_least, join, version_numbers};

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
    pub external: Option<String>,
    pub unresolved: Option<String>,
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
}

/// The adapter's whole answer: the JDK's version, javac's errors, and each call's answer.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AdapterOutput {
    pub java: String,
    pub errors: u64,
    pub first_errors: Vec<String>,
    pub calls: Vec<AdapterCall>,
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

/// A new, empty scratch folder in the system's temporary folder.
fn scratch_folder() -> Result<std::path::PathBuf, String> {
    let base = std::env::temp_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for attempt in 0..100u32 {
        let folder = base.join(format!(
            "code-graph-javac-{}-{stamp:x}-{attempt}",
            std::process::id()
        ));
        match std::fs::create_dir(&folder) {
            Ok(()) => return Ok(folder),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("no scratch folder could be made".to_string())
}

/// Writes the repo's Java files, but a module declaration, and the adapter under `scratch`, runs it
/// and reads its answer.
fn run_in(
    scratch: &Path,
    files: &[(String, String)],
    program: &str,
) -> Result<AdapterOutput, String> {
    let io = |error: std::io::Error| error.to_string();
    let repo = scratch.join("repo");
    for (rel, text) in files {
        let base = rel.rsplit('/').next().unwrap_or(rel);
        if !rel.ends_with(".java") || base == MODULE_DECLARATION {
            continue;
        }
        let file = Path::new(&join(&[&repo.to_string_lossy(), rel])).to_path_buf();
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(io)?;
        }
        std::fs::write(&file, text).map_err(io)?;
    }
    std::fs::create_dir_all(&repo).map_err(io)?;
    // The class path: an empty folder.
    let classes = scratch.join("classes");
    std::fs::create_dir(&classes).map_err(io)?;
    let adapter = scratch.join("adapter");
    std::fs::create_dir(&adapter).map_err(io)?;
    std::fs::write(adapter.join(ADAPTER_FILE), ADAPTER).map_err(io)?;
    let run = Command::new(program)
        .arg(adapter.join(ADAPTER_FILE))
        .arg(&repo)
        .arg(&classes)
        .current_dir(&adapter)
        .output();
    let output = match run {
        Err(error) => {
            return Err(format!(
                "the javac adapter failed: spawnSync {program} {}",
                match error.kind() {
                    std::io::ErrorKind::NotFound => "ENOENT".to_string(),
                    std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
                    _ => error.to_string(),
                }
            ));
        }
        Ok(output) => output,
    };
    if !output.status.success() {
        return Err(format!(
            "the javac adapter failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())
}

/// Runs the adapter on the repo's Java files, written to a scratch folder, and returns its answer.
pub fn run_adapter(files: &[(String, String)], program: &str) -> Result<AdapterOutput, String> {
    let scratch = scratch_folder()?;
    let answer = run_in(&scratch, files, program);
    let _ = std::fs::remove_dir_all(&scratch);
    answer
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
/// two fit, the one that starts on its first line; or none.
fn node_of(nodes: &[Place], decl: &Declaration) -> Option<usize> {
    let fit: Vec<&Place> = nodes
        .iter()
        .filter(|n| n.name == decl.name && n.start <= decl.end && n.end >= decl.start)
        .collect();
    if fit.len() == 1 {
        return Some(fit[0].index);
    }
    let same_start: Vec<&&Place> = fit.iter().filter(|n| n.start == decl.start).collect();
    (same_start.len() == 1).then(|| same_start[0].index)
}

/// The answers for the graph's calls, one per call, in order.
pub fn answer_calls(
    nodes: &[ToolNode],
    calls: &[crate::contract::ToolCall],
    out: &AdapterOutput,
) -> Vec<ToolAnswer> {
    let mut by_file: HashMap<&str, Vec<Place>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        by_file.entry(node.path.as_str()).or_default().push(Place {
            index,
            name: &node.name,
            start: node.start,
            end: node.end,
        });
    }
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
            return unresolved();
        };
        match node_at(repo) {
            None => unresolved(),
            Some(node) => ToolAnswer::Resolved {
                nodes: vec![node],
                may: may_of(c, Some(node)),
            },
        }
    };
    calls
        .iter()
        .map(|call| {
            by_place
                .get(&(call.path.as_str(), call.pos, call.name.as_str()))
                .map(|c| answer_of(c))
                .unwrap_or_else(unresolved)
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
}

impl OpenedTool for OpenedJavac {
    fn answer(&self, input: &ToolInput, _sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let out = run_adapter(&input.files, &self.program)?;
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

    fn open(&self, _repo_dir: &Path, found: &FoundCopy, _places: &CopyPlaces) -> Opened {
        Opened::Tool(Box::new(OpenedJavac {
            program: found.path.clone(),
        }))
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
    use crate::contract::ToolCall;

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
            },
            ToolCall {
                path: "M.java".into(),
                pos: 20,
                name: "step".into(),
                in_macro: false,
            },
            ToolCall {
                path: "M.java".into(),
                pos: 30,
                name: "println".into(),
                in_macro: false,
            },
            ToolCall {
                path: "M.java".into(),
                pos: 40,
                name: "gone".into(),
                in_macro: false,
            },
        ];
        let out = AdapterOutput {
            java: "21".into(),
            errors: 0,
            first_errors: vec![],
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
