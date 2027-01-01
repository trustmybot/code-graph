//! Type-based resolution for C and C++. clangd makes the edges of the graph's calls; C and C++
//! share it, and a file's language is what the project's compile database says. clangd reads the
//! repo as that database says (`compile_commands.json` at the repo's root, else in `build/`); with
//! none, or a partial one, type-based resolution does not run.
//!
//! Each file the database compiles is opened, then each header those files include; for each call
//! the built-in parser found, clangd's `textDocument/symbolInfo` names the symbol, which is:
//! - resolved, when its definition, else its declaration, is in the repo and one node fits it by
//!   place (a construction resolves to its class);
//! - external, when it is declared and defined outside the repo;
//! - unresolved, otherwise, as on an error clangd reports at the call.
//!
//! A C++ call of a virtual member function also gets may edges, rule `override`, to each override
//! below the receiver's static class, from clangd's implementations and type hierarchy. Each file's
//! document symbols give the functions a macro's expansion defines (code-graph-extract's
//! macro_functions). clangd runs with no background index and no `--query-driver`.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use crate::contract::{
    AccessAnswer, Answered, BuiltWith, FoundCopy, LanguageTool, MadeNode, MayEdgeGroup, Opened,
    OpenedTool, ProgramCopy, ReleaseArchive, ReleaseAsset, ToolAnswer, ToolCall, ToolCopy,
    ToolField, ToolInput, ToolRelease, ToolSink,
};
use crate::environment::ProcessEnv;
use crate::js_json;
use crate::kit::{CopyPlaces, at_least, cwd, join, normalize, resolve, version_numbers};
use crate::lsp::{HERE, LanguageServer, PathStyle, file_uri, standard_path, uri_path};
use crate::marked::{Lost, failed_answer};

/// Where clangd looks for the project's compile database beside the code: the folder, then its `build/`.
pub const DATABASE_PLACES: [&str; 2] = ["compile_commands.json", "build/compile_commands.json"];

/// clangd's flags: no index written to disk, no driver of the repo run, no checks beside the compiler's.
pub const CLANGD_FLAGS: [&str; 5] = [
    "--background-index=false",
    "--clang-tidy=false",
    "--header-insertion=never",
    "--pch-storage=memory",
    "--log=error",
];

/// The longest one file's answers may take.
pub const FILE_TIMEOUT: Duration = Duration::from_secs(300);

/// The program type-based resolution for C and C++ runs, as the find order names it.
pub const CLANGD: &str = "clangd";

/// The lowest clangd code-graph supports: the first whose symbolInfo gives declaration and
/// definition ranges.
pub const LOWEST_CLANGD: &str = "16";

/// The clangd release code-graph installs when a machine has none it supports.
pub const CLANGD_RELEASE: &str = "23.1.0";
const RELEASE_PAGE: &str = "https://github.com/clangd/clangd/releases";

/// The rule of a may edge to an override.
pub const OVERRIDE_RULE: &str = "override";

/// The note of a run whose clangd tags no document symbol.
pub const UNTAGGED_NOTE: &str = "its document symbols carry no tags, which tell a definition from a declaration, so no function a macro's expansion defines is a node";

/// LSP's symbol kind of a constructor and a destructor, and the kinds of a function a call can be
/// written in.
const CONSTRUCTOR_KIND: i64 = 9;
const FUNCTION_KINDS: [i64; 3] = [6, CONSTRUCTOR_KIND, 12];

/// The C++ endings clang's driver compiles as C++ (clang's types.def): the rest it compiles as C.
const CPP_ENDINGS: [&str; 19] = [
    "cc", "cp", "cxx", "cpp", "c++", "cppm", "ixx", "hh", "hpp", "hxx", "h++", "C", "CC", "CPP",
    "CXX", "C++", "ii", "mm", "M",
];

/// clangd's release for each machine, as the TypeScript CLANGD_PIN lists it.
pub fn clangd_pin() -> ToolRelease {
    let asset = |system: &str, sha256: &str| ReleaseAsset {
        url: format!(
            "{RELEASE_PAGE}/download/{CLANGD_RELEASE}/clangd-{system}-{CLANGD_RELEASE}.zip"
        ),
        archive: ReleaseArchive::Zip {
            from: format!("clangd_{CLANGD_RELEASE}/"),
            to: String::new(),
        },
        sha256: Some(sha256.to_string()),
        sha512: None,
    };
    let mac = asset(
        "mac",
        "1082e6638223b785ca2daf0939f13afcd0bb95c84ee9a4bbaff4745365159253",
    );
    ToolRelease {
        version: CLANGD_RELEASE.to_string(),
        page: RELEASE_PAGE.to_string(),
        assets: [
            ("darwin-arm64".to_string(), mac.clone()),
            ("darwin-x64".to_string(), mac),
            (
                "linux-x64".to_string(),
                asset(
                    "linux",
                    "e53b1a96196095faedb7642cf64964f7fb9ad4a0c1f00dd2c172a3d9dcbafdfd",
                ),
            ),
            (
                "win32-x64".to_string(),
                asset(
                    "windows",
                    "23412a240756a162e7b98a282f36aa2a23a88db5ce16a0cbc4fef7253768c810",
                ),
            ),
        ]
        .into_iter()
        .collect(),
        every_machine: None,
    }
}

/// Whether a `clangd --version` report is at or above the lowest clangd code-graph supports: the
/// version after `clangd version ` at a word's start.
pub fn supported_clangd(report: &str) -> bool {
    const LEAD: &str = "clangd version ";
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    for (at, _) in report.match_indices(LEAD) {
        if report[..at].chars().next_back().is_some_and(word) {
            continue;
        }
        let rest = &report.as_bytes()[at + LEAD.len()..];
        let mut end = 0;
        while end < rest.len() && rest[end].is_ascii_digit() {
            end += 1;
        }
        if end == 0 {
            continue;
        }
        while end + 1 < rest.len() && rest[end] == b'.' && rest[end + 1].is_ascii_digit() {
            end += 1;
            while end < rest.len() && rest[end].is_ascii_digit() {
                end += 1;
            }
        }
        let version = &report[at + LEAD.len()..at + LEAD.len() + end];
        return at_least(&version_numbers(version), &version_numbers(LOWEST_CLANGD));
    }
    false
}

/// Whether a character is whitespace to JavaScript's `\s`.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// Splits a shell command line the way the database's `command` is written (POSIX shell words).
pub fn shell_words(command: &str) -> Vec<String> {
    let chars: Vec<char> = command.chars().collect();
    let mut out = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\\' && i + 1 < chars.len() {
            i += 1;
            word.push(chars[i]);
            in_word = true;
        } else if ch == '\'' {
            let end = chars[i + 1..].iter().position(|c| *c == '\'');
            match end {
                Some(end) => {
                    word.extend(&chars[i + 1..i + 1 + end]);
                    i += 1 + end;
                }
                None => {
                    word.extend(&chars[i + 1..]);
                    i = chars.len();
                }
            }
            in_word = true;
        } else if ch == '"' {
            i += 1;
            while i < chars.len() && chars[i] != '"' {
                if chars[i] == '\\' && i + 1 < chars.len() && "\"\\$`".contains(chars[i + 1]) {
                    i += 1;
                }
                word.push(chars[i]);
                i += 1;
            }
            in_word = true;
        } else if js_space(ch) {
            if in_word {
                out.push(std::mem::take(&mut word));
            }
            word.clear();
            in_word = false;
        } else {
            word.push(ch);
            in_word = true;
        }
        i += 1;
    }
    if in_word {
        out.push(word);
    }
    out
}

/// The words of a database's `command`: as a POSIX shell splits them, but on Windows a backslash is
/// itself, except before a double quote.
fn command_words(style: PathStyle, command: &str) -> Vec<String> {
    if style == PathStyle::Posix {
        return shell_words(command);
    }
    let kept = command.replace('\\', r"\\").replace(r#"\\""#, r#"\""#);
    shell_words(&kept)
}

/// The language a command compiles its file in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    C,
    Cpp,
}

/// The last part of a path, as `path.basename`.
fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

/// The language a command compiles its file in (clang's driver): the last `-x` before it, else a
/// C++ driver, else the ending.
pub(crate) fn dialect_of(style: PathStyle, argv: &[String], file: &str) -> Dialect {
    let mut x: Option<&str> = None;
    let mut i = 1;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "-x" && i + 1 < argv.len() {
            i += 1;
            x = Some(&argv[i]);
        } else if a.starts_with("-x") && a.len() > 2 {
            x = Some(&a[2..]);
        }
        i += 1;
    }
    if let Some(x) = x {
        return if x.starts_with("c++") || x.starts_with("objective-c++") {
            Dialect::Cpp
        } else {
            Dialect::C
        };
    }
    let driver = style.slashed(argv.first().map(String::as_str).unwrap_or(""));
    let driver = basename(&driver);
    if driver.contains("++") || argv.iter().any(|a| a == "--driver-mode=g++") {
        return Dialect::Cpp;
    }
    let ending = match file.rfind('.') {
        Some(at) => &file[at + 1..],
        None => file,
    };
    if CPP_ENDINGS.contains(&ending) {
        Dialect::Cpp
    } else {
        Dialect::C
    }
}

/// The database's files in the repo, by path, with the language each one's command says, and the
/// folder that holds it.
#[derive(Clone, Debug, PartialEq)]
pub struct Database {
    pub folder: String,
    pub files: HashMap<String, Dialect>,
}

/// A path's real path, in the form a URI's path has, or None when it is not there.
fn real_path(path: &str) -> Option<String> {
    std::fs::canonicalize(path)
        .ok()
        .map(|p| standard_path(&p.to_string_lossy()))
}

/// The path from `from` to `to`, both absolute, as `path.relative`.
fn relative(from: &str, to: &str) -> String {
    let from = normalize(from);
    let to = normalize(to);
    if from == to {
        return String::new();
    }
    let a: Vec<&str> = from
        .split(|c| HERE.separates(c))
        .filter(|p| !p.is_empty())
        .collect();
    let b: Vec<&str> = to
        .split(|c| HERE.separates(c))
        .filter(|p| !p.is_empty())
        .collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut parts: Vec<&str> = vec![".."; a.len() - common];
    parts.extend(&b[common..]);
    parts.join("/")
}

/// The repo's path of a file, or None outside the repo.
fn inside(root: &str, file: &str) -> Option<String> {
    let rel = relative(root, file);
    (!rel.starts_with("..") && !rel.starts_with('/')).then_some(rel)
}

/// The project's compile database for the repo, or why there is none to use.
pub fn find_database(repo_dir: &Path) -> Result<Database, String> {
    let dir = repo_dir.to_string_lossy();
    let root = real_path(&dir).unwrap_or_else(|| dir.to_string());
    let Some(place) = DATABASE_PLACES
        .iter()
        .find(|p| Path::new(&join(&[&root, p])).exists())
    else {
        return Err(format!(
            "no compile database: no {} in the repo",
            DATABASE_PLACES.join(" or ")
        ));
    };
    let file = format!("{root}/{place}");
    let partial = |why: String| format!("the compile database {place} is partial: {why}");
    // As Node reads it as UTF-8: a byte that is not UTF-8 becomes U+FFFD.
    let entries = std::fs::read(&file)
        .map_err(|error| error.to_string())
        .and_then(|bytes| js_json::parse(&String::from_utf8_lossy(&bytes)))
        .map_err(|why| partial(format!("it is not JSON ({why})")))?;
    let entries = match entries {
        Value::Array(entries) if !entries.is_empty() => entries,
        _ => return Err(partial("it holds no entry".to_string())),
    };
    let mut files = HashMap::new();
    for (i, entry) in entries.iter().enumerate() {
        let text = |key: &str| entry.get(key).and_then(Value::as_str);
        let argv: Option<Vec<String>> = match entry.get("arguments") {
            Some(Value::Array(args)) => Some(
                args.iter()
                    .map(|a| a.as_str().unwrap_or_default().to_string())
                    .collect(),
            ),
            _ => text("command").map(|command| command_words(HERE, command)),
        };
        let (Some(directory), Some(name), Some(argv)) = (text("directory"), text("file"), argv)
        else {
            return Err(partial(format!(
                "entry {} has no directory, file and command",
                i + 1
            )));
        };
        if argv.is_empty() {
            return Err(partial(format!(
                "entry {} has no directory, file and command",
                i + 1
            )));
        }
        let abs = resolve(&resolve(&cwd(), directory), name);
        let Some(real) = Path::new(&abs).exists().then(|| real_path(&abs)).flatten() else {
            return Err(partial(format!(
                "entry {} names {name}, which is not on disk",
                i + 1
            )));
        };
        let Some(key) = inside(&root, &real) else {
            continue;
        };
        files
            .entry(key)
            .or_insert_with(|| dialect_of(HERE, &argv, &real));
    }
    let folder = match file.rfind('/') {
        Some(at) => file[..at].to_string(),
        None => ".".to_string(),
    };
    Ok(Database { folder, files })
}

/// The compile database clangd would read in the repo, as its place and the hash of its text, or "none".
fn database_state(repo_dir: &str) -> String {
    let Some(place) = DATABASE_PLACES
        .iter()
        .find(|p| Path::new(&join(&[repo_dir, p])).exists())
    else {
        return "none".to_string();
    };
    match std::fs::read(join(&[repo_dir, place])) {
        Ok(bytes) => {
            let hex: String = Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            format!("{place} sha256:{hex}")
        }
        Err(_) => format!("{place} unreadable"),
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Position {
    pub line: i64,
    pub character: i64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Location {
    pub uri: String,
    pub range: Range,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct Diagnostic {
    range: Range,
    severity: Option<i64>,
}

/// clangd's `textDocument/symbolInfo` answer for one symbol.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDetails {
    #[serde(default)]
    pub name: String,
    pub container_name: Option<String>,
    pub usr: Option<String>,
    pub declaration_range: Option<Location>,
    pub definition_range: Option<Location>,
}

/// One symbol of a file's outline (`textDocument/documentSymbol`), as the dispatch rules read it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutlineSymbol {
    #[serde(default)]
    kind: i64,
    range: Option<Range>,
    selection_range: Option<Range>,
    children: Option<Vec<OutlineSymbol>>,
}

/// A UTF-16 offset in a text as an LSP position: its line and its UTF-16 column, both from 0.
pub fn position_at(text: &[u16], offset: i64) -> Position {
    let mut line = 0;
    let mut start = 0i64;
    for (i, unit) in text.iter().enumerate() {
        let i = i as i64;
        if i >= offset {
            break;
        }
        if *unit == u16::from(b'\n') {
            line += 1;
            start = i + 1;
        }
    }
    Position {
        line,
        character: offset - start,
    }
}

/// The UTF-16 offset of an LSP position in a text: `position_at` the other way.
fn offset_at(text: &[u16], at: Position) -> i64 {
    let mut lines = text.split_inclusive(|unit| *unit == u16::from(b'\n'));
    let above: usize = lines
        .by_ref()
        .take(usize::try_from(at.line).unwrap_or(0))
        .map(<[u16]>::len)
        .sum();
    above as i64 + at.character
}

fn before(a: Position, b: Position) -> bool {
    a.line < b.line || (a.line == b.line && a.character <= b.character)
}

/// Whether an error clangd reports is at the call: its range holds the call's name, or starts on its line.
fn error_at(errors: &[Diagnostic], at: Position) -> bool {
    errors.iter().any(|d| {
        d.range.start.line == at.line || (before(d.range.start, at) && before(at, d.range.end))
    })
}

/// A node of one file, by its index among all the input's nodes.
#[derive(Clone, Copy)]
struct Place<'a> {
    index: usize,
    name: &'a str,
    start: u32,
    end: u32,
}

type NodesByFile<'a> = HashMap<&'a str, Vec<Place<'a>>>;

/// The repo's path of a URI clangd gives, or None outside the repo.
fn repo_path(root: &str, uri: &str) -> Option<String> {
    let file = uri_path(uri);
    let file = real_path(&file).unwrap_or(file);
    inside(root, &file)
}

/// The last part of a qualified C++ name, `a::b::` or `a::b`, or "" for none.
fn last_part(container: Option<&str>) -> &str {
    let container = container.unwrap_or("");
    let container = container.strip_suffix("::").unwrap_or(container);
    container.rsplit("::").next().unwrap_or("")
}

/// Whether clang's USR names a class, a structure, a union or a template of one, the kind before its name.
fn class_usr(usr: Option<&str>) -> bool {
    let mut parts = usr.unwrap_or("").rsplit('@');
    parts.next();
    parts.next().is_some_and(|kind| {
        ["S", "U", "SA", "UA"].contains(&kind) || kind.starts_with("ST>") || kind.starts_with("SP>")
    })
}

/// The one symbol clangd gives at a call, when it is of the call's name; a using-declaration's
/// own symbol (`@UD@` in its USR) is left out. At another name of a class clangd gives the class and
/// that name, and at one of a pointer or a built-in type the name alone: the class is the symbol.
fn symbol_named<'a>(symbols: &'a [SymbolDetails], name: &str) -> Option<&'a SymbolDetails> {
    let named: Vec<&SymbolDetails> = symbols
        .iter()
        .filter(|s| !s.usr.as_deref().is_some_and(|usr| usr.contains("@UD@")))
        .collect();
    if let [one, other] = named[..]
        && one.name != other.name
        && (one.name == name || other.name == name)
    {
        let class = if one.name == name { other } else { one };
        return class_usr(class.usr.as_deref()).then_some(class);
    }
    (named.len() == 1 && named[0].name == name).then(|| named[0])
}

/// Whether what is asked about at `pos` is what the brackets opened there construct: a call is asked
/// about at its name, and a construction that names no class where its arguments open.
fn at_brackets(text: &[u16], pos: i64) -> bool {
    is_unit(text, pos, '(') || is_unit(text, pos, '{')
}

/// Whether a symbol is a constructor. The container of a template's names its arguments, so that one
/// is told by its USR: a function (`@F@`) of the class of its name.
fn is_constructor(symbol: &SymbolDetails) -> bool {
    let name = &symbol.name;
    let usr = symbol.usr.as_deref().unwrap_or("");
    last_part(symbol.container_name.as_deref()) == name
        || usr.find(&format!("@F@{name}#")).is_some_and(|at| {
            let class = &usr[..at];
            class.ends_with(&format!("@{name}")) || class.contains(&format!("@{name}>"))
        })
}

/// The constructor clangd gives where a construction's arguments open.
fn constructor_in(symbols: &[SymbolDetails]) -> Option<&SymbolDetails> {
    match symbols {
        [one] if is_constructor(one) => Some(one),
        _ => None,
    }
}

/// Whether the brackets at `pos` are `{…}` and hold no value, several, or one that ends in no bracket:
/// the one result of a call may be the object itself.
fn lists_values(text: &[u16], pos: i64) -> bool {
    if !is_unit(text, pos, '{') {
        return false;
    }
    let mut depth = 0;
    let mut at = pos;
    while let Some(unit) = unit_at(text, at) {
        match char::from_u32(u32::from(unit)) {
            Some('{' | '(' | '[') => depth += 1,
            Some('}' | ')' | ']') => depth -= 1,
            Some(',') if depth == 1 => return true,
            _ => {}
        }
        if depth == 0 {
            let last = word_end_before(text, at);
            return last == pos || !(is_unit(text, last, ')') || is_unit(text, last, '}'));
        }
        at += 1;
    }
    false
}

/// The offset of the last character before `at` that is no space.
fn word_end_before(text: &[u16], at: i64) -> i64 {
    let mut end = at - 1;
    while space_unit(unit_at(text, end)) {
        end -= 1;
    }
    end
}

/// The offset of the last character of the type written right before the member declared at `at`:
/// `T member_`. None with a `*`, a `&` or anything else between.
fn type_before(text: &[u16], at: i64) -> Option<i64> {
    let end = word_end_before(text, at);
    (end < at - 1 && word_unit(unit_at(text, end))).then_some(end)
}

/// The node of the graph that fits a symbol by place: of its name, in its file, over its line (from
/// 1), the innermost one, or the outermost for a constructor's class. None when none or two fit.
fn node_at(
    nodes: &NodesByFile,
    file: &str,
    name: &str,
    line: i64,
    outermost: bool,
) -> Option<usize> {
    let fit: Vec<&Place> = nodes
        .get(file)
        .map(|all| {
            all.iter()
                .filter(|n| {
                    n.name == name && i64::from(n.start) <= line && i64::from(n.end) >= line
                })
                .collect()
        })
        .unwrap_or_default();
    let sizes = fit.iter().map(|n| i64::from(n.end) - i64::from(n.start));
    let pick = if outermost { sizes.max() } else { sizes.min() }?;
    let chosen: Vec<&&Place> = fit
        .iter()
        .filter(|n| i64::from(n.end) - i64::from(n.start) == pick)
        .collect();
    (chosen.len() == 1).then(|| chosen[0].index)
}

const UNRESOLVED: ToolAnswer = ToolAnswer::Unresolved {
    reason: None,
    may: Vec::new(),
};
const EXTERNAL: ToolAnswer = ToolAnswer::External { may: Vec::new() };

/// The answer for one call from clangd's symbol at its position; `external` gets the path of a
/// declaration outside the repo.
fn answer_of(
    root: &str,
    nodes: &NodesByFile,
    symbol: Option<&SymbolDetails>,
    definitions: Option<&[Location]>,
    external: &mut BTreeSet<String>,
) -> ToolAnswer {
    let Some(s) = symbol else {
        return UNRESOLVED;
    };
    let constructor = is_constructor(s);
    let definition = match definitions {
        Some([one]) => Some(one),
        _ => s.definition_range.as_ref(),
    };
    let place = if constructor {
        s.declaration_range.as_ref()
    } else {
        definition.or(s.declaration_range.as_ref())
    };
    let Some(place) = place else {
        return UNRESOLVED;
    };
    let Some(file) = repo_path(root, &place.uri) else {
        // Declared outside the repo: external, unless the repo defines it.
        if definition.is_some_and(|d| repo_path(root, &d.uri).is_some()) {
            return UNRESOLVED;
        }
        external.insert(uri_path(&place.uri));
        return EXTERNAL;
    };
    match node_at(
        nodes,
        &file,
        &s.name,
        place.range.start.line + 1,
        constructor,
    ) {
        Some(node) => ToolAnswer::Resolved {
            nodes: vec![node],
            may: Vec::new(),
        },
        None => UNRESOLVED,
    }
}

/// Whether clang's USR names a member function: a function (`@F@`) declared in a class, a
/// structure, a class template, a partial specialization or a union.
pub fn member_function_usr(usr: Option<&str>) -> bool {
    let Some(usr) = usr else { return false };
    let Some(at) = usr.rfind("@F@") else {
        return false;
    };
    if at == 0 {
        return false;
    }
    let head = &usr[..at];
    head.match_indices('@').any(|(i, _)| {
        let rest = &head[i + 1..];
        ["ST", "SP", "S", "U"].iter().any(|kind| {
            rest.strip_prefix(kind)
                .is_some_and(|after| after.starts_with('@') || after.starts_with('>'))
        })
    })
}

/// How a call names the object its member function is called on, read off the text before the
/// name: qualified by a class, implicit (`m()`), `this->m()`, or through a value whose last
/// character is at the offset given.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Receiver {
    Qualified,
    Implicit,
    This(i64),
    Value(i64),
}

fn unit_at(text: &[u16], i: i64) -> Option<u16> {
    usize::try_from(i).ok().and_then(|i| text.get(i).copied())
}

fn is_unit(text: &[u16], i: i64, c: char) -> bool {
    unit_at(text, i) == Some(c as u16)
}

fn space_unit(unit: Option<u16>) -> bool {
    unit.and_then(|u| char::from_u32(u32::from(u)))
        .is_some_and(js_space)
}

fn word_unit(unit: Option<u16>) -> bool {
    unit.and_then(|u| char::from_u32(u32::from(u)))
        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Whether `word` ends at `i` in `text`, not inside a longer word.
fn word_ends_at(text: &[u16], i: i64, word: &str) -> bool {
    let units: Vec<u16> = word.encode_utf16().collect();
    let len = units.len() as i64;
    let start = i - len + 1;
    if start < 0 {
        return false;
    }
    (0..len).all(|k| unit_at(text, start + k) == Some(units[k as usize]))
        && !word_unit(unit_at(text, start - 1))
}

/// The receiver of the call whose name starts at `pos` in `text` (UTF-16 units).
pub fn receiver_of(text: &[u16], pos: i64) -> Receiver {
    let mut i = pos - 1;
    let skip_space = |i: &mut i64| {
        while *i >= 0 && space_unit(unit_at(text, *i)) {
            *i -= 1;
        }
    };
    skip_space(&mut i);
    // `p->template m<T>()` names the member after the keyword.
    if word_ends_at(text, i, "template") {
        i -= "template".len() as i64;
        skip_space(&mut i);
    }
    if is_unit(text, i, ':') && is_unit(text, i - 1, ':') {
        return Receiver::Qualified;
    }
    if is_unit(text, i, '.') {
        i -= 1;
    } else if is_unit(text, i, '>') && is_unit(text, i - 1, '-') {
        i -= 2;
    } else {
        return Receiver::Implicit;
    }
    skip_space(&mut i);
    if word_ends_at(text, i, "this") {
        Receiver::This(i)
    } else {
        Receiver::Value(i)
    }
}

/// Whether the text up to and with `at` ends with `(*this)`, spaces allowed between its parts.
fn ends_with_own_object(text: &[u16], at: i64) -> bool {
    let mut i = at;
    let skip = |i: &mut i64| {
        while *i >= 0 && space_unit(unit_at(text, *i)) {
            *i -= 1;
        }
    };
    if !is_unit(text, i, ')') {
        return false;
    }
    i -= 1;
    skip(&mut i);
    for c in "this".chars().rev() {
        if !is_unit(text, i, c) {
            return false;
        }
        i -= 1;
    }
    skip(&mut i);
    if !is_unit(text, i, '*') {
        return false;
    }
    i -= 1;
    skip(&mut i);
    is_unit(text, i, '(')
}

fn holds(s: &OutlineSymbol, at: Position) -> bool {
    s.range
        .is_some_and(|range| before(range.start, at) && before(at, range.end))
}

/// Whether a position is inside a constructor or a destructor of a file's outline.
fn in_constructor(outline: &[OutlineSymbol], at: Position) -> bool {
    outline.iter().any(|s| {
        holds(s, at)
            && (s.kind == CONSTRUCTOR_KIND
                || in_constructor(s.children.as_deref().unwrap_or(&[]), at))
    })
}

/// The place of the name of the innermost function of a file's outline around a position.
fn enclosing_function_name(outline: &[OutlineSymbol], at: Position) -> Option<Position> {
    fn walk(symbols: &[OutlineSymbol], at: Position, found: &mut Option<Position>) {
        for s in symbols {
            if !holds(s, at) {
                continue;
            }
            if FUNCTION_KINDS.contains(&s.kind) {
                *found = s.selection_range.map(|r| r.start);
            }
            walk(s.children.as_deref().unwrap_or(&[]), at, found);
        }
    }
    let mut found = None;
    walk(outline, at, &mut found);
    found
}

fn at_json(uri: &str, position: Position) -> Value {
    json!({ "textDocument": { "uri": uri }, "position": position })
}

/// What an answer about a place is kept under: its file's path, as a URI has more than one spelling.
fn place_key(uri: &str, position: Position) -> String {
    format!("{}:{}:{}", uri_path(uri), position.line, position.character)
}

/// The symbol id of a type hierarchy item's class.
fn symbol_id(item: &Value) -> Option<&str> {
    item.get("data")
        .and_then(|d| d.get("symbolID"))
        .and_then(Value::as_str)
}

/// A list of values from an answer: an array's items, or none.
fn items(answer: Option<Value>) -> Vec<Value> {
    match answer {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn locations(answer: Option<Value>) -> Vec<Location> {
    items(answer)
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect()
}

/// clangd's answers about virtual dispatch, each asked once. A question clangd refuses has no answer.
#[derive(Default)]
struct Dispatch {
    overriders: HashMap<String, Vec<Location>>,
    direct: HashMap<String, Vec<Location>>,
    lines: HashMap<String, Option<HashSet<String>>>,
    classes: HashMap<String, Option<Value>>,
    subclasses: HashMap<String, HashSet<String>>,
}

impl Dispatch {
    fn implementations(
        &mut self,
        server: &mut LanguageServer,
        key: &str,
        place: Value,
    ) -> Vec<Location> {
        if let Some(found) = self.direct.get(key) {
            return found.clone();
        }
        let found = locations(server.request("textDocument/implementation", place).ok());
        self.direct.insert(key.to_string(), found.clone());
        found
    }

    /// Every method that overrides the declaration `usr` names, at any depth.
    fn overriders_of(
        &mut self,
        server: &mut LanguageServer,
        usr: &str,
        place: Value,
    ) -> Vec<Location> {
        if let Some(found) = self.overriders.get(usr) {
            return found.clone();
        }
        let mut found = Vec::new();
        let mut seen = HashSet::new();
        let mut level = self.implementations(server, usr, place);
        while !level.is_empty() {
            let fresh: Vec<Location> = level
                .into_iter()
                .filter(|loc| !seen.contains(&place_key(&loc.uri, loc.range.start)))
                .collect();
            for loc in &fresh {
                seen.insert(place_key(&loc.uri, loc.range.start));
            }
            found.extend(fresh.iter().cloned());
            level = Vec::new();
            for loc in &fresh {
                let at = at_json(&loc.uri, loc.range.start);
                level.extend(self.implementations(
                    server,
                    &place_key(&loc.uri, loc.range.start),
                    at,
                ));
            }
        }
        self.overriders.insert(usr.to_string(), found.clone());
        found
    }

    /// The class a method at `loc` is a member of, with every class above it, by symbol ids.
    fn line_of(&mut self, server: &mut LanguageServer, loc: &Location) -> Option<HashSet<String>> {
        let key = place_key(&loc.uri, loc.range.start);
        if let Some(line) = self.lines.get(&key) {
            return line.clone();
        }
        let answer = items(
            server
                .request(
                    "textDocument/prepareTypeHierarchy",
                    at_json(&loc.uri, loc.range.start),
                )
                .ok(),
        );
        let line = match answer.as_slice() {
            [one] if symbol_id(one).is_some() => {
                fn walk(data: &Value, ids: &mut HashSet<String>) {
                    if let Some(id) = data.get("symbolID").and_then(Value::as_str) {
                        ids.insert(id.to_string());
                    }
                    for parent in data
                        .get("parents")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                    {
                        walk(parent, ids);
                    }
                }
                let mut ids = HashSet::new();
                walk(&one["data"], &mut ids);
                Some(ids)
            }
            _ => None,
        };
        self.lines.insert(key, line.clone());
        line
    }

    /// The class the type hierarchy gives at a place, or None.
    fn class_named_at(
        &mut self,
        server: &mut LanguageServer,
        uri: &str,
        position: Position,
    ) -> Option<Value> {
        let key = place_key(uri, position);
        if let Some(class) = self.classes.get(&key) {
            return class.clone();
        }
        let answer = items(
            server
                .request("textDocument/prepareTypeHierarchy", at_json(uri, position))
                .ok(),
        );
        let class = match answer.as_slice() {
            [one] if symbol_id(one).is_some() => Some(one.clone()),
            _ => None,
        };
        self.classes.insert(key, class.clone());
        class
    }

    /// The class of the receiver whose last character is at a place: the class its static type names.
    fn class_at(
        &mut self,
        server: &mut LanguageServer,
        uri: &str,
        position: Position,
    ) -> Option<Value> {
        let types = locations(
            server
                .request("textDocument/typeDefinition", at_json(uri, position))
                .ok(),
        );
        match types.as_slice() {
            [one] => self.class_named_at(server, &one.uri, one.range.start),
            _ => None,
        }
    }

    /// The symbol ids of the classes below `item`, at any depth.
    fn below(&mut self, server: &mut LanguageServer, item: &Value) -> HashSet<String> {
        let id = symbol_id(item).unwrap_or_default().to_string();
        if let Some(ids) = self.subclasses.get(&id) {
            return ids.clone();
        }
        let mut ids = HashSet::new();
        let mut level = vec![item.clone()];
        while !level.is_empty() {
            let mut next = Vec::new();
            for i in &level {
                next.extend(items(
                    server
                        .request("typeHierarchy/subtypes", json!({ "item": i }))
                        .ok(),
                ));
            }
            level = next
                .into_iter()
                .filter(|i| symbol_id(i).is_some_and(|id| !ids.contains(id)))
                .collect();
            for i in &level {
                ids.insert(symbol_id(i).unwrap_or_default().to_string());
            }
        }
        self.subclasses.insert(id, ids.clone());
        ids
    }

    /// Whether the method at `loc` is a member of `receiver` or of a class below it.
    fn is_at_or_below(
        &mut self,
        server: &mut LanguageServer,
        loc: &Location,
        receiver: &Value,
    ) -> bool {
        let Some(line) = self.line_of(server, loc) else {
            return false;
        };
        if symbol_id(receiver).is_some_and(|id| line.contains(id)) {
            return true;
        }
        let below = self.below(server, receiver);
        line.iter().any(|id| below.contains(id))
    }
}

/// What one call's may edges are read from.
struct CallSite<'a> {
    call: &'a ToolCall,
    text: &'a [u16],
    uri: &'a str,
    outline: &'a [OutlineSymbol],
}

/// The may edges of a call by virtual dispatch, as the TypeScript `overridesOf` makes them.
fn overrides_of(
    server: &mut LanguageServer,
    dispatch: &mut Dispatch,
    root: &str,
    nodes: &NodesByFile,
    answer: &ToolAnswer,
    symbol: &SymbolDetails,
    site: &CallSite,
) -> Vec<usize> {
    let must = match answer {
        ToolAnswer::Resolved { nodes, .. } => nodes.first().copied(),
        ToolAnswer::External { .. } => None,
        _ => return Vec::new(),
    };
    if site.call.in_macro || !member_function_usr(symbol.usr.as_deref()) {
        return Vec::new();
    }
    let pos = i64::from(site.call.pos);
    let receiver = receiver_of(site.text, pos);
    if receiver == Receiver::Qualified {
        return Vec::new();
    }
    let call_at = position_at(site.text, pos);
    let is_value = matches!(receiver, Receiver::Value(_));
    if !is_value && in_constructor(site.outline, call_at) {
        return Vec::new();
    }
    let usr = symbol.usr.as_deref().unwrap_or_default();
    let overriders = dispatch.overriders_of(server, usr, at_json(site.uri, call_at));
    if overriders.is_empty() {
        return Vec::new();
    }
    let receiver_at = match receiver {
        Receiver::This(at) | Receiver::Value(at) => Some(at),
        _ => None,
    };
    let mut below =
        receiver_at.and_then(|at| dispatch.class_at(server, site.uri, position_at(site.text, at)));
    let on_self = !is_value || receiver_at.is_some_and(|at| ends_with_own_object(site.text, at));
    if below.is_none()
        && on_self
        && let Some(name) = enclosing_function_name(site.outline, call_at)
    {
        below = dispatch.class_named_at(server, site.uri, name);
    }
    let mut found = BTreeSet::new();
    for loc in &overriders {
        if let Some(class) = &below
            && !dispatch.is_at_or_below(server, loc, class)
        {
            continue;
        }
        let node = repo_path(root, &loc.uri)
            .and_then(|file| node_at(nodes, &file, &symbol.name, loc.range.start.line + 1, false));
        if let Some(node) = node
            && Some(node) != must
        {
            found.insert(node);
        }
    }
    found.into_iter().collect()
}

/// JavaScript's default sort order of strings: by UTF-16 code units.
fn js_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// The files to ask, in order: the database's own, then the headers they include; each opened,
/// with its errors kept.
fn files_to_ask(
    server: &mut LanguageServer,
    root: &str,
    database: &Database,
    texts: &HashMap<&str, &str>,
    errors: &mut HashMap<String, Vec<Diagnostic>>,
) -> Result<Vec<String>, String> {
    let mut first: Vec<String> = database
        .files
        .keys()
        .filter(|f| texts.contains_key(f.as_str()))
        .cloned()
        .collect();
    first.sort_by(|a, b| js_order(a, b));
    let mut seen: HashSet<String> = first.iter().cloned().collect();
    let mut queue: VecDeque<String> = first.into();
    let mut order = Vec::new();
    while let Some(file) = queue.pop_front() {
        let path = format!("{root}/{file}");
        let uri = file_uri(&path);
        let language = match database.files.get(&file) {
            Some(Dialect::Cpp) => "cpp",
            _ => "c",
        };
        let diagnostics = server.open(&uri, language, texts[file.as_str()], FILE_TIMEOUT, &path)?;
        let found: Vec<Diagnostic> = diagnostics
            .into_iter()
            .filter_map(|d| serde_json::from_value::<Diagnostic>(d).ok())
            .filter(|d| d.severity == Some(1))
            .collect();
        errors.insert(file.clone(), found);
        order.push(file);
        let links = items(Some(server.request(
            "textDocument/documentLink",
            json!({ "textDocument": { "uri": uri } }),
        )?));
        for link in links {
            let Some(target) = link.get("target").and_then(Value::as_str) else {
                continue;
            };
            let Some(included) = repo_path(root, target) else {
                continue;
            };
            if seen.contains(&included) || !texts.contains_key(included.as_str()) {
                continue;
            }
            seen.insert(included.clone());
            queue.push_back(included);
        }
    }
    Ok(order)
}

/// How many questions about accesses clangd has before it at a time: each is answered from a syntax
/// tree it holds, so the time is that of passing messages.
const ACCESSES_IN_FLIGHT: usize = 64;

/// The accesses of the repo clangd is asked about, and what it answered.
struct Accesses<'a> {
    all: &'a [ToolCall],
    /// Those of each file whose name a field of the repo has: no other can reach one.
    of: HashMap<&'a str, Vec<usize>>,
    /// The field nodes of each file and name.
    fields: HashMap<(&'a str, &'a str), Vec<(usize, &'a ToolField)>>,
    answers: Vec<AccessAnswer>,
    unanswered: BTreeSet<usize>,
}

impl<'a> Accesses<'a> {
    fn new(input: &'a ToolInput) -> Self {
        let all = input.accesses.as_deref().unwrap_or_default();
        let mut fields: HashMap<_, Vec<_>> = HashMap::new();
        for (i, field) in input.fields.iter().flatten().enumerate() {
            let key = (field.path.as_str(), field.name.as_str());
            fields.entry(key).or_default().push((i, field));
        }
        let names: HashSet<&str> = fields.keys().map(|(_, name)| *name).collect();
        let mut of: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, access) in all.iter().enumerate() {
            if names.contains(access.name.as_str()) {
                of.entry(access.path.as_str()).or_default().push(i);
            }
        }
        Self {
            all,
            unanswered: of.values().flatten().copied().collect(),
            of,
            fields,
            answers: vec![AccessAnswer::default(); all.len()],
        }
    }

    /// Asks about the accesses of a file, but where clangd reports an error.
    fn ask(
        &mut self,
        server: &mut LanguageServer,
        root: &str,
        (file, uri, text): (&str, &str, &[u16]),
        errors: &[Diagnostic],
    ) {
        let lines = Lines::of(text);
        let mut asked = Vec::new();
        let mut questions = Vec::new();
        for &i in self.of.get(file).into_iter().flatten() {
            let at = lines.position(i64::from(self.all[i].pos));
            if !error_at(errors, at) {
                asked.push(i);
                questions.push(("textDocument/symbolInfo", at_json(uri, at)));
            }
        }
        let answers = server.request_each(&questions, ACCESSES_IN_FLIGHT);
        for (i, answer) in asked.into_iter().zip(answers) {
            let symbols = answer.and_then(Result::ok).map(symbols_in);
            // Code no build holds, or that depends on a template's argument, has no symbol.
            let Some(symbols) = symbols.filter(|all| !all.is_empty()) else {
                continue;
            };
            self.unanswered.remove(&i);
            let field = match &symbols[..] {
                [one] if one.name == self.all[i].name => self.field_at(root, one),
                _ => None,
            };
            self.answers[i].fields.extend(field);
        }
    }

    /// The field node of a data member clangd names: of its class, in the file and over the line it is
    /// declared at.
    fn field_at(&self, root: &str, symbol: &SymbolDetails) -> Option<usize> {
        let holder = class_of_member(symbol)?;
        let place = symbol.declaration_range.as_ref()?;
        let file = repo_path(root, &place.uri)?;
        let line = place.range.start.line + 1;
        let own = self.fields.get(&(file.as_str(), symbol.name.as_str()))?;
        let mut fit = own.iter().filter(|(_, field)| {
            i64::from(field.start) <= line
                && i64::from(field.end) >= line
                && last_name(&field.holder) == holder
        });
        let (one, _) = fit.next()?;
        fit.next().is_none().then_some(*one)
    }
}

/// The last part of a node's qualified name.
fn last_name(qualified: &str) -> &str {
    qualified.rsplit('.').next().unwrap_or(qualified)
}

/// The own name of the class, structure or union a data member is of, by its USR; None for what is no
/// data member of a class with a name. A member of an anonymous union or structure in it (`@Ua`, `@Sa`)
/// is the class's ([class.union.anon]; C11 6.7.2.1 p13).
fn class_of_member(symbol: &SymbolDetails) -> Option<&str> {
    let usr = symbol.usr.as_deref()?;
    let mut class = usr.strip_suffix(symbol.name.as_str())?.strip_suffix('@')?;
    class = class.strip_suffix("@FI").unwrap_or(class);
    let container = symbol.container_name.as_deref()?;
    let mut parts = scope_parts(container);
    while let Some(outer) = class.strip_suffix("@Ua").or(class.strip_suffix("@Sa")) {
        class = outer;
        parts.pop();
    }
    // `typedef struct { … } at;` names its structure by the typedef, in the USR alone.
    if let Some((kind, name)) = class.rsplit_once('@')
        && (kind.ends_with("@SA") || kind.ends_with("@UA"))
    {
        return Some(name);
    }
    // A specialization is named with its arguments, which its node's name leaves out.
    let own = parts.pop()?.split('<').next()?;
    (class_usr(Some(class)) && !own.is_empty() && !own.starts_with('(')).then_some(own)
}

/// The parts of a scope clangd names, `a::B<c::D>::`; what is in a template's arguments is of its part.
fn scope_parts(scope: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let (mut from, mut depth) = (0, 0);
    for (i, c) in scope.char_indices() {
        match c {
            '<' => depth += 1,
            '>' => depth -= 1,
            ':' if depth == 0 && scope[i + 1..].starts_with(':') => {
                parts.push(&scope[from..i]);
                from = i + 2;
            }
            _ => {}
        }
    }
    if from < scope.len() {
        parts.push(&scope[from..]);
    }
    parts
}

/// Where each line of a text starts.
struct Lines(Vec<i64>);

impl Lines {
    fn of(text: &[u16]) -> Self {
        let breaks = text.iter().enumerate();
        let after = breaks.filter(|(_, unit)| **unit == u16::from(b'\n'));
        Self(
            std::iter::once(0)
                .chain(after.map(|(i, _)| i as i64 + 1))
                .collect(),
        )
    }

    /// As [`position_at`], for many places of one text.
    fn position(&self, offset: i64) -> Position {
        let line = self.0.partition_point(|start| *start <= offset) - 1;
        Position {
            line: line as i64,
            character: offset - self.0[line],
        }
    }
}

/// What the TypeScript `macroFunctions` answers, as code-graph-extract gives it.
#[derive(Deserialize)]
struct MacroMade {
    made: Vec<MadeNode>,
    untagged: bool,
}

/// Asks clangd about every call of the files it can read by the database; the rest are unresolved.
pub fn answer_calls(
    repo_dir: &Path,
    database: &Database,
    input: &ToolInput,
    program: &str,
    env: &ProcessEnv,
    sink: &mut dyn ToolSink,
) -> Result<Vec<ToolAnswer>, String> {
    let dir = repo_dir.to_string_lossy();
    let root = real_path(&dir).unwrap_or_else(|| dir.to_string());
    let mut nodes: NodesByFile = HashMap::new();
    let mut parser_nodes: HashMap<&str, Vec<Value>> = HashMap::new();
    for (index, node) in input.nodes.iter().enumerate() {
        nodes.entry(node.path.as_str()).or_default().push(Place {
            index,
            name: &node.name,
            start: node.start,
            end: node.end,
        });
        parser_nodes.entry(node.path.as_str()).or_default().push(
            json!({ "index": index, "name": node.name, "start": node.start, "end": node.end }),
        );
    }
    let texts: HashMap<&str, &str> = input
        .files
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect();
    let mut answers: Vec<ToolAnswer> = input.calls.iter().map(|_| UNRESOLVED).collect();
    let mut external = BTreeSet::new();
    let mut args = vec![format!("--compile-commands-dir={}", database.folder)];
    args.extend(CLANGD_FLAGS.iter().map(|f| (*f).to_string()));
    let mut server = LanguageServer::start(CLANGD, program, &args, Path::new(&root), env, &[])?;
    let mut progress = Progress::default();
    let mut accesses = Accesses::new(input);
    let asked = ask_all(
        &mut server,
        &root,
        database,
        input,
        &texts,
        &nodes,
        &parser_nodes,
        &mut answers,
        &mut accesses,
        &mut progress,
        &mut external,
        sink,
    );
    let stopped = server.stopped_why().map(str::to_string);
    server.close();
    sink.accessed(accesses.answers);
    sink.unanswered(accesses.unanswered.into_iter().collect());
    match (asked, stopped) {
        // A server that ends midway leaves the answers it had given.
        (Err(_), Some(why)) if progress.answered > 0 => {
            let mut failed = HashMap::new();
            for &i in &progress.left {
                let call = &input.calls[i];
                answers[i] = failed_answer();
                // Whether a constructor runs at brackets is what clangd was to say: no call is known there.
                let text = texts.get(call.path.as_str()).copied().unwrap_or_default();
                let text: Vec<u16> = text.encode_utf16().collect();
                if !at_brackets(&text, i64::from(call.pos)) {
                    failed.insert((call.path.as_str(), call.pos, call.name.as_str()), &*why);
                }
            }
            let lost = Lost {
                answered: input.calls.iter().map(|call| call.path.clone()).collect(),
                ended: Some(why.clone()),
                ..Lost::default()
            };
            if let Some(note) = lost.note(input, &failed) {
                sink.note(&note);
            }
        }
        (asked, _) => asked?,
    }
    let mut places: Vec<String> = external.into_iter().collect();
    places.sort_by(|a, b| js_order(a, b));
    sink.read_from(&places);
    Ok(answers)
}

/// How far clangd got: how many calls it answered, and the calls it is still to be asked about.
#[derive(Default)]
struct Progress {
    answered: usize,
    left: BTreeSet<usize>,
}

/// The body of answer_calls, between starting clangd and stopping it.
#[allow(clippy::too_many_arguments)]
fn ask_all(
    server: &mut LanguageServer,
    root: &str,
    database: &Database,
    input: &ToolInput,
    texts: &HashMap<&str, &str>,
    nodes: &NodesByFile,
    parser_nodes: &HashMap<&str, Vec<Value>>,
    answers: &mut [ToolAnswer],
    accesses: &mut Accesses,
    progress: &mut Progress,
    external: &mut BTreeSet<String>,
    sink: &mut dyn ToolSink,
) -> Result<(), String> {
    server.request(
        "initialize",
        json!({
            "processId": std::process::id(),
            "rootUri": file_uri(root),
            "capabilities": { "textDocument": { "publishDiagnostics": {}, "documentSymbol": { "hierarchicalDocumentSymbolSupport": true } } },
        }),
    )?;
    server.notify("initialized", json!({}))?;
    let mut errors = HashMap::new();
    // Every file is opened before any is asked, so a definition in one is known to a call in another.
    let asked = files_to_ask(server, root, database, texts, &mut errors)?;
    let mut dispatch = Dispatch::default();
    let mut calls_of: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, call) in input.calls.iter().enumerate() {
        calls_of.entry(call.path.as_str()).or_default().push(i);
    }
    for file in &asked {
        progress
            .left
            .extend(calls_of.get(file.as_str()).into_iter().flatten());
    }
    let mut untagged = false;
    for file in &asked {
        let uri = file_uri(&format!("{root}/{file}"));
        let outline_answer = server.request(
            "textDocument/documentSymbol",
            json!({ "textDocument": { "uri": uri } }),
        )?;
        let made: MacroMade = code_graph_extract::c::macro_functions::macro_functions(
            file,
            &outline_answer.to_string(),
            &Value::from(parser_nodes.get(file.as_str()).cloned().unwrap_or_default()).to_string(),
        )
        .and_then(|text| serde_json::from_str(&text).map_err(|error| error.to_string()))?;
        untagged |= made.untagged;
        if !made.made.is_empty() {
            sink.made(made.made);
        }
        let outline: Vec<OutlineSymbol> =
            serde_json::from_value(outline_answer).unwrap_or_default();
        let text: Vec<u16> = texts[file.as_str()].encode_utf16().collect();
        let file_errors = errors.remove(file).unwrap_or_default();
        for &i in calls_of.get(file.as_str()).into_iter().flatten() {
            let call = &input.calls[i];
            let at = position_at(&text, i64::from(call.pos));
            if error_at(&file_errors, at) {
                progress.left.remove(&i);
                continue;
            }
            let place = at_json(&uri, at);
            let symbols = symbols_at(server, &place)?;
            if at_brackets(&text, i64::from(call.pos)) {
                let site = (uri.as_str(), &text[..], i64::from(call.pos));
                let class = class_constructed(server, root, texts, site, &symbols)?;
                answers[i] = answer_of(root, nodes, class.as_ref(), None, external);
                progress.left.remove(&i);
                progress.answered += 1;
                continue;
            }
            let definitions = match server.request("textDocument/definition", place)? {
                Value::Array(found) => Some(
                    found
                        .into_iter()
                        .filter_map(|d| serde_json::from_value::<Location>(d).ok())
                        .collect::<Vec<_>>(),
                ),
                _ => None,
            };
            let symbol = symbol_named(&symbols, &call.name);
            // At another name of a class, the definition clangd gives is that name's own.
            let definitions = definitions.filter(|_| symbol.is_none_or(|s| s.name == call.name));
            let answer = answer_of(root, nodes, symbol, definitions.as_deref(), external);
            let site = CallSite {
                call,
                text: &text,
                uri: &uri,
                outline: &outline,
            };
            let may = match symbol {
                Some(symbol) => {
                    overrides_of(server, &mut dispatch, root, nodes, &answer, symbol, &site)
                }
                None => Vec::new(),
            };
            // A question for may edges the server ended at is no error there: the call is not answered.
            if let Some(why) = server.stopped_why() {
                return Err(why.to_string());
            }
            answers[i] = with_may(answer, may);
            progress.left.remove(&i);
            progress.answered += 1;
        }
        accesses.ask(server, root, (file, &uri, &text), &file_errors);
        if let Some(why) = server.stopped_why() {
            return Err(why.to_string());
        }
    }
    if untagged {
        sink.note(UNTAGGED_NOTE);
    }
    let asked: HashSet<&str> = asked.iter().map(String::as_str).collect();
    let unasked: HashSet<&str> = input
        .calls
        .iter()
        .map(|c| c.path.as_str())
        .filter(|f| !asked.contains(f))
        .collect();
    if !unasked.is_empty() {
        let n = unasked.len();
        sink.note(&format!(
            "{n} file{} the compile database neither compiles nor includes, whose calls are unresolved",
            if n == 1 { "" } else { "s" }
        ));
    }
    Ok(())
}

/// What clangd's symbolInfo gives at a place.
fn symbols_at(server: &mut LanguageServer, place: &Value) -> Result<Vec<SymbolDetails>, String> {
    let found = server.request("textDocument/symbolInfo", place.clone())?;
    Ok(symbols_in(found))
}

/// The symbols of a `textDocument/symbolInfo` answer.
fn symbols_in(answer: Value) -> Vec<SymbolDetails> {
    items(Some(answer))
        .into_iter()
        .filter_map(|s| serde_json::from_value(s).ok())
        .collect()
}

/// The one class among what clangd gives at a name, another name of it beside it or not.
fn sole_class(symbols: Vec<SymbolDetails>) -> Option<SymbolDetails> {
    let mut classes = symbols.into_iter().filter(|s| class_usr(s.usr.as_deref()));
    let class = classes.next();
    class.filter(|_| classes.next().is_none())
}

/// The class a construction makes an object of whose arguments open at `pos` of `uri`, where clangd
/// gives `inside`: the one the name before them is, a base's or the constructor's own; else that of
/// the member or the variable the name is, by its declaration; else that of the constructor. Where
/// clangd shows no constructor, only a member's list of values makes an object, of a structure that
/// has none ([dcl.init.aggr]); a function's declaration does not, nor a member a call's result is.
fn class_constructed(
    server: &mut LanguageServer,
    root: &str,
    texts: &HashMap<&str, &str>,
    (uri, text, pos): (&str, &[u16], i64),
    inside: &[SymbolDetails],
) -> Result<Option<SymbolDetails>, String> {
    let before = at_json(uri, position_at(text, word_end_before(text, pos)));
    let named = symbols_at(server, &before)?;
    let constructor = constructor_in(inside);
    let is_member =
        matches!(&named[..], [one] if one.usr.as_deref().is_some_and(|usr| usr.contains("@FI@")));
    let holder = named.first().and_then(|one| one.declaration_range.clone());
    if let Some(class) = sole_class(named) {
        return Ok(Some(class));
    }
    if constructor.is_none() && !(is_member && lists_values(text, pos)) {
        return Ok(None);
    }
    if let Some(place) = holder
        && let Some(file) = repo_path(root, &place.uri)
        && let Some(declared_in) = texts.get(file.as_str())
    {
        let declared_in: Vec<u16> = declared_in.encode_utf16().collect();
        let at = offset_at(&declared_in, place.range.start);
        if let Some(end) = type_before(&declared_in, at) {
            let ty = at_json(&place.uri, position_at(&declared_in, end));
            if let Some(class) = sole_class(symbols_at(server, &ty)?) {
                return Ok(Some(class));
            }
        }
    }
    Ok(constructor.cloned())
}

/// The answer with its may edges, rule `override`, when it has any.
fn with_may(answer: ToolAnswer, may: Vec<usize>) -> ToolAnswer {
    if may.is_empty() {
        return answer;
    }
    let group = vec![MayEdgeGroup {
        rule: OVERRIDE_RULE.to_string(),
        nodes: may,
    }];
    match answer {
        ToolAnswer::Resolved { nodes, .. } => ToolAnswer::Resolved { nodes, may: group },
        ToolAnswer::External { .. } => ToolAnswer::External { may: group },
        other => other,
    }
}

/// clangd, the type-based tool for C and C++.
pub struct ClangdTool {
    copy: ToolCopy,
}

/// clangd opened for one repo with its compile database.
struct OpenedClangd {
    repo_dir: std::path::PathBuf,
    database: Database,
    program: String,
    env: ProcessEnv,
}

impl OpenedTool for OpenedClangd {
    fn answer(&self, input: &ToolInput, sink: &mut dyn ToolSink) -> Result<Answered, String> {
        let answers = answer_calls(
            &self.repo_dir,
            &self.database,
            input,
            &self.program,
            &self.env,
            sink,
        )?;
        Ok(Answered::Answers(answers))
    }
}

impl LanguageTool for ClangdTool {
    fn name(&self) -> &str {
        "clangd"
    }

    fn copy(&self) -> &ToolCopy {
        &self.copy
    }

    fn open(&self, repo_dir: &Path, found: &FoundCopy, places: &CopyPlaces) -> Opened {
        match find_database(repo_dir) {
            Ok(database) => Opened::Tool(Box::new(OpenedClangd {
                repo_dir: repo_dir.to_path_buf(),
                database,
                program: found.path.clone(),
                env: places.env.clone(),
            })),
            Err(why) => Opened::Unavailable(why),
        }
    }

    /// The project's compile database, which a build makes and git does not hold, and whether each
    /// header outside the repo its answers name is still on disk.
    fn built_with(
        &self,
        repo_dir: &Path,
        places: &[String],
        _found: &FoundCopy,
        _copy_places: &CopyPlaces,
    ) -> BuiltWith {
        let mut lines = vec![format!(
            "compile database: {}",
            database_state(&repo_dir.to_string_lossy())
        )];
        for place in places {
            let held = if Path::new(place).exists() {
                "held"
            } else {
                "not held"
            };
            lines.push(format!("{place}: {held}"));
        }
        BuiltWith {
            packages: lines.join("\n"),
        }
    }
}

/// clangd: the find order's copy, installed from clangd's own release when the machine has none.
pub static CLANGD_TOOL: LazyLock<ClangdTool> = LazyLock::new(|| ClangdTool {
    copy: ToolCopy::Program(ProgramCopy {
        program: CLANGD.to_string(),
        what: "clangd".to_string(),
        version_args: vec!["--version".to_string()],
        env: Vec::new(),
        report: Box::new(|output| {
            output
                .stdout
                .trim()
                .split('\n')
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        }),
        lowest: format!("clangd {LOWEST_CLANGD}"),
        supported: Box::new(supported_clangd),
        user_places: None,
        program_installs: true,
        release: Some(clangd_pin()),
    }),
});

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::ToolNode;

    fn node(path: &str, name: &str, start: u32, end: u32) -> ToolNode {
        ToolNode {
            path: path.into(),
            name: name.into(),
            start,
            end,
        }
    }

    fn utf16(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    #[test]
    fn supported_clangds_start_at_16() {
        assert!(supported_clangd(
            "Apple clangd version 17.0.0 (clang-1700.6.3.2)"
        ));
        assert!(supported_clangd("clangd version 16.0.0"));
        assert!(!supported_clangd("clangd version 15.0.7"));
        assert!(!supported_clangd("xclangd version 20"));
        assert!(!supported_clangd("nothing"));
    }

    #[test]
    fn shell_words_split_as_a_posix_shell_does() {
        assert_eq!(
            shell_words(r#"cc -DX="a b" 'c d' e\ f  -o"g\"h""#),
            ["cc", "-DX=a b", "c d", "e f", "-og\"h"]
        );
        assert!(shell_words("   ").is_empty());
    }

    #[test]
    fn a_files_language_is_its_commands() {
        let argv = |words: &[&str]| words.iter().map(|w| (*w).to_string()).collect::<Vec<_>>();
        assert_eq!(
            dialect_of(HERE, &argv(&["cc", "-x", "c++", "a.c"]), "/r/a.c"),
            Dialect::Cpp
        );
        assert_eq!(
            dialect_of(HERE, &argv(&["cc", "-xc", "a.cc"]), "/r/a.cc"),
            Dialect::C
        );
        assert_eq!(
            dialect_of(HERE, &argv(&["/usr/bin/clang++", "a.c"]), "/r/a.c"),
            Dialect::Cpp
        );
        assert_eq!(
            dialect_of(HERE, &argv(&["cc", "a.cc"]), "/r/a.cc"),
            Dialect::Cpp
        );
        assert_eq!(
            dialect_of(HERE, &argv(&["cc", "a.c"]), "/r/a.c"),
            Dialect::C
        );
    }

    #[test]
    fn positions_count_utf16_units() {
        let text = utf16("a\né𝄞b\nc");
        assert_eq!(
            position_at(&text, 0),
            Position {
                line: 0,
                character: 0
            }
        );
        assert_eq!(
            position_at(&text, 5),
            Position {
                line: 1,
                character: 3
            }
        );
        assert_eq!(
            position_at(&text, 7),
            Position {
                line: 2,
                character: 0
            }
        );
    }

    #[test]
    fn receivers_are_read_off_the_text_before_the_name() {
        let at = |text: &str| {
            let units = utf16(text);
            receiver_of(&units, units.len() as i64)
        };
        assert_eq!(at("p->"), Receiver::Value(0));
        assert_eq!(at("r . "), Receiver::Value(0));
        assert_eq!(at("this->"), Receiver::This(3));
        assert_eq!(at("x = "), Receiver::Implicit);
        assert_eq!(at("Base::"), Receiver::Qualified);
        assert_eq!(at("p->template "), Receiver::Value(0));
        assert_eq!(at("mythis->"), Receiver::Value(5));
        assert!(ends_with_own_object(&utf16("( * this )"), 9));
        assert!(!ends_with_own_object(&utf16("(*that)"), 6));
    }

    #[test]
    fn member_functions_are_named_by_their_usr() {
        assert!(member_function_usr(Some("c:@S@Shape@F@area#1")));
        assert!(member_function_usr(Some("c:@N@yard@ST>1#T@Box@F@get#")));
        assert!(member_function_usr(Some("c:@U@u@F@f#")));
        assert!(!member_function_usr(Some("c:@F@ripen#I#")));
        assert!(!member_function_usr(Some("c:@SA@x@F@f#")));
        assert!(!member_function_usr(None));
    }

    #[test]
    fn a_node_fits_by_name_file_and_line() {
        let all = [
            node("a.cc", "Plot", 3, 10),
            node("a.cc", "Plot", 5, 5),
            node("a.cc", "acres", 6, 6),
        ];
        let mut nodes: NodesByFile = HashMap::new();
        for (index, n) in all.iter().enumerate() {
            nodes.entry(n.path.as_str()).or_default().push(Place {
                index,
                name: &n.name,
                start: n.start,
                end: n.end,
            });
        }
        assert_eq!(node_at(&nodes, "a.cc", "Plot", 5, false), Some(1));
        assert_eq!(node_at(&nodes, "a.cc", "Plot", 5, true), Some(0));
        assert_eq!(node_at(&nodes, "a.cc", "acres", 7, false), None);
        assert_eq!(node_at(&nodes, "b.cc", "acres", 6, false), None);
    }

    #[test]
    fn paths_are_relative_as_node_makes_them() {
        assert_eq!(relative("/r", "/r/a/b.c"), "a/b.c");
        assert_eq!(relative("/r", "/r"), "");
        assert_eq!(relative("/r/x", "/r/y/z"), "../y/z");
        assert_eq!(inside("/r", "/s/a.h"), None);
        assert_eq!(last_part(Some("a::b::")), "b");
        assert_eq!(last_part(None), "");
    }

    #[test]
    fn a_windows_command_keeps_its_backslashes() {
        let windows = PathStyle::Windows;
        let command = r#""C:\Program Files\g++\gcc.exe" -DV=\"1\" -c C:\r\a.c"#;
        let words = command_words(windows, command);
        assert_eq!(
            words,
            [
                r"C:\Program Files\g++\gcc.exe",
                r#"-DV="1""#,
                "-c",
                r"C:\r\a.c"
            ]
        );
        assert_eq!(dialect_of(windows, &words, "C:/r/a.c"), Dialect::C);
        let words = command_words(windows, r"C:\llvm\clang++.exe -c a.c");
        assert_eq!(dialect_of(windows, &words, "C:/r/a.c"), Dialect::Cpp);
        assert_eq!(
            command_words(PathStyle::Posix, r"cc a\ b.c"),
            ["cc", "a b.c"]
        );
    }

    #[test]
    fn a_place_is_kept_under_one_key_however_its_uri_is_written() {
        let at = Position {
            line: 3,
            character: 5,
        };
        let key = place_key("file:///r/a+b.cc", at);
        assert_eq!(place_key("file:///r/a%2Bb.cc", at), key);
        assert_ne!(place_key("file:///r/a+c.cc", at), key);
    }

    #[test]
    fn with_no_database_the_tool_is_unavailable() {
        let empty =
            std::env::temp_dir().join(format!("code-graph-clangd-empty-{}", std::process::id()));
        std::fs::create_dir_all(&empty).unwrap();
        let found = FoundCopy {
            whose: "user".into(),
            path: "/nowhere/clangd".into(),
            version: String::new(),
            note: None,
        };
        let Opened::Unavailable(why) = CLANGD_TOOL.open(&empty, &found, &CopyPlaces::default())
        else {
            panic!("no database opens nothing");
        };
        assert_eq!(
            why,
            "no compile database: no compile_commands.json or build/compile_commands.json in the repo"
        );
        std::fs::write(empty.join("compile_commands.json"), "[{").unwrap();
        let Opened::Unavailable(why) = CLANGD_TOOL.open(&empty, &found, &CopyPlaces::default())
        else {
            panic!("a database that is not JSON opens nothing");
        };
        assert_eq!(
            why,
            "the compile database compile_commands.json is partial: it is not JSON (JSON Parse error: Expected '}')"
        );
        std::fs::remove_dir_all(&empty).unwrap();
    }
}
