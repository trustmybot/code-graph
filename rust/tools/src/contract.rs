//! The contract between the build and a language's own tool, the twin of the tool part of
//! src/languages/contract.ts: what a repo gives its tool (ToolInput), what the tool answers for each
//! call (ToolAnswer) and access (AccessAnswer), the nodes it makes (MadeNode), and the facts the find
//! order reads (ToolCopy). Each answer's JSON text is the TypeScript one's, key for key.
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};
use std::collections::BTreeMap;
use std::path::Path;

use crate::kit::CopyPlaces;

/// A node of the graph a tool may resolve a call to: its file, its own name and its lines. Its
/// index in ToolInput's nodes is how an answer names it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ToolNode {
    pub path: String,
    pub name: String,
    pub start: u32,
    pub end: u32,
}

/// A call the graph holds, as the built-in parser found it: its file, its position (UTF-16 units)
/// and the name it calls; `in_macro` on a name written as a call in a macro's input.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ToolCall {
    pub path: String,
    pub pos: u32,
    pub name: String,
    #[serde(
        rename = "inMacro",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub in_macro: bool,
    /// Set on a member read as a value and not called, which is answered as a call of it is, but an
    /// accessor's getter alone, and `NotACall` for a member that holds no function; among the
    /// accesses, on one that reads a field and writes none.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read: bool,
}

/// A field node of the graph a tool may resolve an access to: its file, the qualified name of the
/// class that holds it, its own name and its lines.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ToolField {
    pub path: String,
    pub holder: String,
    pub name: String,
    pub start: u32,
    pub end: u32,
}

/// The tool's answer for one access: the fields it proves the access reaches and the accessors it
/// proves the access runs instead, by index; and the methods, no accessor among them, it proves a read
/// to give as a value. All empty when it proves none. `outside` when it names what a read of Python
/// reaches, and all of it is outside the repo; unset, that is not known.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct AccessAnswer {
    pub fields: Vec<usize>,
    pub accessors: Vec<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub methods: Vec<usize>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub outside: bool,
}

/// Why an unresolved call has no target, from the tool's own facts at the call: one closed set for
/// every language (CODE_GRAPH.md, "The three states of a call site").
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum UnresolvedReason {
    Indirect,
    UntypedReceiver,
    NoDeclaration,
    ToolError,
    Ambiguous,
    OutsideTypeOnly,
    OutsideProduced,
}

/// The reasons, in the order UNRESOLVED_REASONS lists them.
pub const UNRESOLVED_REASONS: [&str; 7] = [
    "indirect",
    "untyped-receiver",
    "no-declaration",
    "tool-error",
    "ambiguous",
    "outside-type-only",
    "outside-produced",
];

/// How an unresolved call whose language states no reason is counted in a split by reason.
pub const REASON_NOT_STATED: &str = "not-stated";

/// The may edges one rule made at a call: each node, by its index, at least one.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MayEdgeGroup {
    pub rule: String,
    pub nodes: Vec<usize>,
}

/// How many may edges a call has: each node one of its groups names, counted once.
pub fn may_candidates(may: &[MayEdgeGroup]) -> usize {
    let mut seen = std::collections::HashSet::new();
    may.iter()
        .flat_map(|group| group.nodes.iter())
        .filter(|node| seen.insert(**node))
        .count()
}

/// The tool's answer for one call (CODE_GRAPH.md, "Name-based and type-based resolution"):
/// resolved to one node or more, external, unresolved with the reason it states, each with its may
/// edges; or, for a name in a macro's input, not a call, or no answer, when the tool cannot read the
/// macro; or a call of its own named symbol.
#[derive(Clone, Debug, PartialEq)]
pub enum ToolAnswer {
    Resolved {
        nodes: Vec<usize>,
        may: Vec<MayEdgeGroup>,
    },
    External {
        may: Vec<MayEdgeGroup>,
    },
    Unresolved {
        reason: Option<UnresolvedReason>,
        may: Vec<MayEdgeGroup>,
    },
    NotACall,
    Unanswered,
    Own,
}

impl Serialize for ToolAnswer {
    /// The TypeScript object, key for key: `may` is absent when the call has none.
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        let may = match self {
            ToolAnswer::Resolved { nodes, may } => {
                map.serialize_entry("nodes", nodes)?;
                may
            }
            ToolAnswer::External { may } => {
                map.serialize_entry("state", "external")?;
                may
            }
            ToolAnswer::Unresolved { reason, may } => {
                map.serialize_entry("state", "unresolved")?;
                if let Some(reason) = reason {
                    map.serialize_entry("reason", reason)?;
                }
                may
            }
            ToolAnswer::NotACall => {
                map.serialize_entry("call", &false)?;
                return map.end();
            }
            ToolAnswer::Unanswered => {
                map.serialize_entry("call", "unanswered")?;
                return map.end();
            }
            ToolAnswer::Own => {
                map.serialize_entry("call", "own")?;
                return map.end();
            }
        };
        if !may.is_empty() {
            map.serialize_entry("may", may)?;
        }
        map.end()
    }
}

/// A node a tool finds that the parser cannot: the parser's node at an index renamed, or a new node
/// in a file over its lines.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum MadeNode {
    Renamed {
        node: usize,
        name: String,
        kind: String,
    },
    Added {
        path: String,
        name: String,
        kind: String,
        start: u32,
        end: u32,
        signature: String,
    },
}

/// What a repo gives its tool: the text of every file of the tool's languages at the commit, the
/// project's settings files, any other file of the commit on request, and the graph's nodes, calls,
/// fields and field accesses in those files.
pub struct ToolInput<'a> {
    pub files: Vec<(String, String)>,
    pub configs: Vec<(String, String)>,
    pub read: &'a dyn Fn(&str) -> Option<String>,
    pub nodes: Vec<ToolNode>,
    pub calls: Vec<ToolCall>,
    pub fields: Option<Vec<ToolField>>,
    pub accesses: Option<Vec<ToolCall>>,
}

/// What a tool tells the build beside its answers, as OpenedTool's callbacks: a note the user can
/// act on, one that only informs them, the places it read installed packages from, the nodes it made,
/// its access answers and the accesses it has none for. A tool that tells none of them calls none.
pub trait ToolSink {
    fn note(&mut self, _text: &str) {}
    fn inform(&mut self, _text: &str) {}
    fn read_from(&mut self, _places: &[String]) {}
    fn made(&mut self, _nodes: Vec<MadeNode>) {}
    fn accessed(&mut self, _answers: Vec<AccessAnswer>) {}
    /// The accesses, by index, the tool has no answer for, which name-based resolution decides.
    fn unanswered(&mut self, _accesses: Vec<usize>) {}
}

/// A sink that keeps nothing.
pub struct NoSink;
impl ToolSink for NoSink {}

/// A tool's answer for a repo: one answer per call, in order, or why it cannot run.
#[derive(Clone, Debug, PartialEq)]
pub enum Answered {
    Answers(Vec<ToolAnswer>),
    Unavailable(String),
}

/// Reads the files of a tool's languages that it is not given: each one's path and text.
pub type LeftOut<'a> = dyn Fn() -> Result<Vec<(String, String)>, String> + 'a;

/// A tool opened for one repo. `Err` is a failure, as a thrown error in TypeScript: its message.
pub trait OpenedTool {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String>;
    /// As `answer`, where the repo has files of the tool's languages that the tool is not given, since
    /// code-graph does not parse them: `left_out` reads the path and the text of each. A tool that
    /// says nothing wrong without them ignores it.
    fn answer_beside(
        &self,
        input: &ToolInput,
        _left_out: &LeftOut,
        sink: &mut dyn ToolSink,
    ) -> Result<Answered, String> {
        self.answer(input, sink)
    }
}

/// A tool opened for one repo, or why it cannot run there.
pub enum Opened {
    Tool(Box<dyn OpenedTool>),
    Unavailable(String),
}

/// The repo's installed packages a tool's answers rest on, at the places it read them, as one text.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct BuiltWith {
    pub packages: String,
}

/// A program code-graph builds from source it carries to run a tool: its name; its key, a digest of
/// all its build rests on; its source's digest; the tool that builds it; where it is kept; and
/// whether it is built there yet.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BuiltHelper {
    pub name: String,
    pub key: String,
    pub source: String,
    pub built_by: String,
    pub path: String,
    pub built: bool,
}

/// A language's own tool, opened for one repo with the copy the find order found.
pub trait LanguageTool: Sync {
    /// What it is, for a reader.
    fn name(&self) -> &str;
    /// Where its copy comes from: the facts the find order reads.
    fn copy(&self) -> &ToolCopy;
    /// Whether it reads a file of the commit besides its languages' own.
    fn reads(&self, _path: &str) -> bool {
        false
    }
    /// Whether it can be given a file of its languages whose name does not tell the language, such as
    /// a script found by its `#!` line.
    fn reads_unnamed(&self) -> bool {
        false
    }
    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened;
    /// For a tool whose `open` is too slow to try only to learn whether it works: the conditions
    /// `open` rests on, read cheaply, as one text. None for a tool whose `open` is itself cheap. A
    /// tool that opens and then answers `Answered::Unavailable` gives what that rested on: with
    /// None, every check would find it opens and build the layer again.
    fn open_conditions(
        &self,
        _repo_dir: &Path,
        _found: &FoundCopy,
        _places: &CopyPlaces,
    ) -> Option<String> {
        None
    }
    /// What its answers rest on beyond the commit and the copy.
    fn built_with(
        &self,
        repo_dir: &Path,
        places: &[String],
        found: &FoundCopy,
        copy_places: &CopyPlaces,
    ) -> BuiltWith;
    /// The program code-graph builds to run the tool with the copy found; None for a tool that
    /// needs none, or a copy that does not say what it would build. It builds nothing.
    fn helper(&self, _found: &FoundCopy, _places: &CopyPlaces) -> Option<BuiltHelper> {
        None
    }
}

/// Whose copy of a tool is used: "setting", "user", or the program's own, by the program's name.
pub type Whose = String;

/// The copy the find order found: whose it is, where it is, and its version as it reports it;
/// `note` says why the user's copy was passed over.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct FoundCopy {
    pub whose: Whose,
    pub path: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Where the copy came from, or that none was found and why.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(untagged)]
pub enum CopySearch {
    Found(FoundCopy),
    Missing { missing: String },
}

/// What a program's version command printed.
pub struct VersionOutput<'a> {
    pub stdout: &'a str,
    pub stderr: &'a str,
}

/// The folders besides PATH where a language's own installer puts the user's copy of a program,
/// for the places searched.
pub type UserPlaces = Box<dyn Fn(&CopyPlaces) -> Vec<String> + Send + Sync>;

/// A program the find order looks for: its file's name; how a reader names it; the arguments that
/// make it report its version and the environment it runs in; its report from its output; the
/// lowest version code-graph supports and whether a report is at or above it; the folders besides
/// PATH where the language's own installer puts the user's copy, for the places searched; whether code-graph keeps a copy in
/// its tools folder; and the release it installs that copy from.
pub struct ProgramCopy {
    pub program: String,
    pub what: String,
    pub version_args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub report: Box<dyn Fn(VersionOutput) -> String + Send + Sync>,
    pub lowest: String,
    pub supported: Box<dyn Fn(&str) -> bool + Send + Sync>,
    pub user_places: Option<UserPlaces>,
    pub program_installs: bool,
    pub release: Option<ToolRelease>,
}

/// A library, a package code-graph loads into its own program, used only from its tools folder at
/// its pin: the package's name, how a reader names it, the files the copy must hold, its release.
pub struct LibraryCopy {
    pub library: String,
    pub what: String,
    pub holds: Vec<String>,
    pub release: ToolRelease,
}

/// A tool's facts for the find order.
pub enum ToolCopy {
    Program(ProgramCopy),
    Library(LibraryCopy),
}

impl ToolCopy {
    /// How a reader names it.
    pub fn what(&self) -> &str {
        match self {
            ToolCopy::Program(p) => &p.what,
            ToolCopy::Library(l) => &l.what,
        }
    }

    /// The release code-graph installs it from, when it has one.
    pub fn release(&self) -> Option<&ToolRelease> {
        match self {
            ToolCopy::Program(p) => p.release.as_ref(),
            ToolCopy::Library(l) => Some(&l.release),
        }
    }
}

/// The release of a tool code-graph installs: its version, its page, its asset by machine
/// (`<os>-<arch>`), and the one asset for every machine.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolRelease {
    pub version: String,
    pub page: String,
    #[serde(default)]
    pub assets: BTreeMap<String, ReleaseAsset>,
    #[serde(default)]
    pub every_machine: Option<ReleaseAsset>,
}

/// One asset of a release: where it is, how it is packed, and its digest, a sha256 in hex or a
/// sha512 in base64.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ReleaseAsset {
    pub url: String,
    pub archive: ReleaseArchive,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub sha512: Option<String>,
}

/// How an asset is packed: the program itself gzipped, or a folder whose files under `from` go
/// under `to` in the tool's own folder.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "format", rename_all = "lowercase")]
pub enum ReleaseArchive {
    Gzip,
    Zip { from: String, to: String },
    Tgz { from: String, to: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(answer: &ToolAnswer) -> String {
        serde_json::to_string(answer).unwrap()
    }

    #[test]
    fn answers_are_the_typescript_objects() {
        let group = MayEdgeGroup {
            rule: "override".into(),
            nodes: vec![3, 4],
        };
        assert_eq!(
            json(&ToolAnswer::Resolved {
                nodes: vec![1],
                may: vec![]
            }),
            r#"{"nodes":[1]}"#
        );
        assert_eq!(
            json(&ToolAnswer::External {
                may: vec![group.clone()]
            }),
            r#"{"state":"external","may":[{"rule":"override","nodes":[3,4]}]}"#
        );
        assert_eq!(
            json(&ToolAnswer::Unresolved {
                reason: Some(UnresolvedReason::UntypedReceiver),
                may: vec![]
            }),
            r#"{"state":"unresolved","reason":"untyped-receiver"}"#
        );
        assert_eq!(json(&ToolAnswer::NotACall), r#"{"call":false}"#);
        assert_eq!(json(&ToolAnswer::Unanswered), r#"{"call":"unanswered"}"#);
        assert_eq!(json(&ToolAnswer::Own), r#"{"call":"own"}"#);
    }

    #[test]
    fn reasons_are_named_as_the_list_names_them() {
        let all = [
            UnresolvedReason::Indirect,
            UnresolvedReason::UntypedReceiver,
            UnresolvedReason::NoDeclaration,
            UnresolvedReason::ToolError,
            UnresolvedReason::Ambiguous,
            UnresolvedReason::OutsideTypeOnly,
            UnresolvedReason::OutsideProduced,
        ];
        let names: Vec<String> = all
            .iter()
            .map(|r| {
                serde_json::to_value(r)
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(names, UNRESOLVED_REASONS);
    }

    #[test]
    fn may_candidates_count_each_node_once() {
        let groups = [
            MayEdgeGroup {
                rule: "a".into(),
                nodes: vec![1, 2],
            },
            MayEdgeGroup {
                rule: "b".into(),
                nodes: vec![2, 3],
            },
        ];
        assert_eq!(may_candidates(&groups), 3);
        assert_eq!(may_candidates(&[]), 0);
    }
}
