//! How a JavaScript or TypeScript import that does not start with a dot names a file of the repo
//! (trustmybot/tmb#147): through a tsconfig's or jsconfig's
//! `paths` and `baseUrl`, by the nearest config above the importing file, or through the name of a
//! package whose package.json is in the repo. Nothing is guessed: an import that names no file of
//! the repo stays unresolved. It also holds the text of each go.mod, which `go_packages` reads, and
//! of each Cargo.toml, which `rust_modules` does.
use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::go_packages::MODULE_FILE;
use crate::json::{self, JsValue};
use crate::posix;
use crate::rust_modules::MANIFEST;

/// The config files an index reads besides the source: every package.json, tsconfig*.json
/// and jsconfig*.json, and every go.mod and Cargo.toml.
pub fn is_import_config_path(rel_path: &str) -> bool {
    let name = posix::basename(rel_path);
    if ["package.json", MODULE_FILE, MANIFEST].contains(&name.as_str()) {
        return true;
    }
    // /^[tj]sconfig(\..+)?\.json$/
    let Some(rest) = name
        .strip_prefix("tsconfig")
        .or_else(|| name.strip_prefix("jsconfig"))
    else {
        return false;
    };
    let Some(middle) = rest.strip_suffix(".json") else {
        return false;
    };
    // `.` in a JavaScript pattern matches anything but a line terminator.
    middle.is_empty()
        || middle.strip_prefix('.').is_some_and(|tail| {
            !tail.is_empty() && !tail.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
        })
}

/// The names of a folder's index file, in the order they are tried.
const INDEX_FILES: [&str; 4] = ["index.ts", "index.tsx", "index.js", "index.jsx"];

/// The files a specifier may name, in the order Node and TypeScript try them; `.js` names its `.ts` source too.
/// A base that ends in a slash, or is the repo's root `.`, names a folder: its index file, never a file of its name.
pub fn file_candidates(base: &str) -> Vec<String> {
    if base == "." || base.ends_with('/') {
        return INDEX_FILES
            .iter()
            .map(|index| posix::join(&[base, index]))
            .collect();
    }
    let stem = strip_script_ending(base);
    let mut candidates = vec![
        base.to_string(),
        format!("{stem}.ts"),
        format!("{stem}.tsx"),
        format!("{stem}.js"),
        format!("{stem}.jsx"),
        format!("{stem}.mjs"),
    ];
    candidates.extend(INDEX_FILES.iter().map(|index| format!("{stem}/{index}")));
    candidates
}

/// `base.replace(/\.(m?js|jsx|ts|tsx)$/, "")`.
fn strip_script_ending(base: &str) -> &str {
    for ending in [".mjs", ".js", ".jsx", ".ts", ".tsx"] {
        if let Some(stem) = base.strip_suffix(ending) {
            return stem;
        }
    }
    base
}

fn first_file(base: &str, files: &HashSet<String>) -> Option<String> {
    let normal = posix::normalize(base);
    if normal.starts_with("..") {
        return None;
    }
    file_candidates(&normal)
        .into_iter()
        .find(|c| files.contains(c))
}

/// JavaScript's `\s`.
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

/// JSON with comments and trailing commas, as tsconfig files are written; None when it is not an object.
pub fn parse_jsonc(text: &str) -> Option<JsValue> {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<char> = Vec::with_capacity(chars.len());
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '"' {
                j += if chars[j] == '\\' { 2 } else { 1 };
            }
            out.extend_from_slice(&chars[i..(j + 1).min(chars.len())]);
            i = j;
        } else if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            out.push('\n');
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            let end = (i + 2..chars.len().saturating_sub(1))
                .find(|&k| chars[k] == '*' && chars[k + 1] == '/');
            i = end.map_or(chars.len(), |end| end + 1);
        } else {
            out.push(c);
        }
        i += 1;
    }
    // .replace(/,(\s*[}\]])/g, "$1")
    let mut cleaned = String::with_capacity(out.len());
    for (k, &c) in out.iter().enumerate() {
        if c == ',' {
            let next = out[k + 1..].iter().find(|&&n| !js_space(n));
            if matches!(next, Some('}' | ']')) {
                continue;
            }
        }
        cleaned.push(c);
    }
    match json::parse(&cleaned)? {
        value @ JsValue::Object(_) => Some(value),
        _ => None,
    }
}

/// One `paths` pattern and the paths it maps to, relative to the repo's top.
#[derive(Debug, Clone, Default)]
struct PathPattern {
    pattern: String,
    targets: Vec<String>,
}

/// One tsconfig's or jsconfig's resolution settings, with every path relative to the repo's top.
#[derive(Debug, Clone, Default)]
struct CompilerPaths {
    base_url: Option<String>,
    paths: Vec<PathPattern>,
    /// The folder the sources are in (`rootDir`), and those their build is written to (`outDir`,
    /// `declarationDir`).
    root_dir: Option<String>,
    out_dirs: [Option<String>; 2],
}

/// One package of the repo: its name, its folder and the files its package.json names as its entry.
#[derive(Debug, Clone)]
struct RepoPackage {
    dir: String,
    entries: Vec<String>,
    /// Each subpath `exports` gives, `.` for the package itself, with the files it may lead to, in
    /// the order they are tried; none for one it closes with `null`.
    exports: Vec<(String, Vec<String>)>,
    /// Each folder a build of the package writes, with the folder of its sources.
    built: Vec<(String, String)>,
}

/// What an import resolved to: the file, or None; `local` when it named the repo's own code, so a miss counts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImportTarget {
    pub file: Option<String>,
    pub local: bool,
}

/// The conditions of `exports` a TypeScript build reads, in the order they are tried. Any other, such
/// as one the repo's own tools set, is tried after them.
const CONDITIONS: [&str; 7] = [
    "source", "types", "import", "module", "default", "require", "node",
];

/// Every string an `exports` target leads to, in the order they are tried: a package may name the
/// files a build writes, which the repo does not hold, beside its sources.
fn export_targets(value: &JsValue) -> Vec<String> {
    match value {
        JsValue::String(s) => vec![s.clone()],
        JsValue::Array(items) => items.iter().flat_map(export_targets).collect(),
        JsValue::Object(entries) => {
            let known = CONDITIONS.iter().filter_map(|key| value.get(key));
            let others = entries
                .iter()
                .filter(|(key, _)| !CONDITIONS.contains(&key.as_str()))
                .map(|(_, target)| target);
            known.chain(others).flat_map(export_targets).collect()
        }
        _ => Vec::new(),
    }
}

fn package_of(dir: String, json: &JsValue) -> Option<(String, RepoPackage)> {
    let name = json
        .get("name")?
        .as_str()
        .filter(|n| !n.is_empty())?
        .to_string();
    let exports: Vec<(String, Vec<String>)> = match json.get("exports") {
        // An exports object keyed by conditions, not subpaths, is the package's one entry.
        Some(JsValue::Object(entries)) if entries.iter().any(|(key, _)| key.starts_with('.')) => {
            entries
                .iter()
                .map(|(key, value)| (key.clone(), export_targets(value)))
                .collect()
        }
        Some(raw) => vec![(".".to_string(), export_targets(raw))],
        None => Vec::new(),
    };
    let dot = exports.iter().find(|(k, _)| k == ".").map(|(_, v)| v);
    let field = |name: &str| json.get(name).and_then(JsValue::as_str).map(str::to_string);
    let entries = [field("source"), field("types"), field("typings")]
        .into_iter()
        .flatten()
        .chain(dot.into_iter().flatten().cloned())
        .chain(field("module"))
        .chain(field("main"))
        .collect();
    Some((
        name,
        RepoPackage {
            dir,
            entries,
            exports,
            built: Vec::new(),
        },
    ))
}

/// The repo's import settings: its tsconfig and jsconfig files and its packages.
#[derive(Debug, Clone, Default)]
pub struct ImportConfig {
    /// Each folder that holds a tsconfig.json (else a jsconfig.json), with its settings after `extends`.
    configs: HashMap<String, CompilerPaths>,
    /// The packages of each name.
    packages: HashMap<String, Vec<RepoPackage>>,
    /// The text of each go.mod, by its path.
    go_modules: HashMap<String, String>,
    /// The files that are Python though their names do not end in `.py`, such as a script found by its
    /// `#!` line; empty until the build names them.
    pub python_files: HashSet<String>,
    /// The text of each Cargo.toml, by its path.
    cargo_manifests: HashMap<String, String>,
}

impl ImportConfig {
    /// `files` holds each config file's repo path and its text, in the order the build lists them.
    pub fn new<P: AsRef<str>, T: AsRef<str>>(files: &[(P, T)]) -> Self {
        let mut parsed: Vec<(String, JsValue)> = Vec::new();
        let mut config = Self::default();
        for (file, text) in files {
            let kept = match posix::basename(file.as_ref()).as_str() {
                MODULE_FILE => Some(&mut config.go_modules),
                MANIFEST => Some(&mut config.cargo_manifests),
                _ => None,
            };
            if let Some(kept) = kept {
                kept.insert(file.as_ref().to_string(), text.as_ref().to_string());
                continue;
            }
            if let Some(json) = parse_jsonc(text.as_ref()) {
                let file = file.as_ref();
                // A path given twice keeps its first place and its last text, as a Map's set does.
                match parsed.iter_mut().find(|(f, _)| f == file) {
                    Some(entry) => entry.1 = json,
                    None => parsed.push((file.to_string(), json)),
                }
            }
        }
        let by_path: HashMap<&str, &JsValue> =
            parsed.iter().map(|(f, j)| (f.as_str(), j)).collect();
        let built: Vec<(String, String, String)> = parsed
            .iter()
            .filter(|(file, _)| posix::basename(file) != "package.json")
            .flat_map(|(file, _)| {
                let paths = compiler_paths(file, &by_path, &mut HashSet::new());
                let dir = posix::dirname(file);
                let root = paths.root_dir;
                paths.out_dirs.into_iter().flatten().filter_map(move |out| {
                    let root = root.clone().filter(|root| *root != out)?;
                    Some((dir.clone(), out, root))
                })
            })
            .collect();
        for (file, json) in &parsed {
            if posix::basename(file) != "package.json" {
                continue;
            }
            let Some((name, mut pkg)) = package_of(posix::dirname(file), json) else {
                continue;
            };
            pkg.built = built
                .iter()
                .filter(|(config, ..)| below(config, &pkg.dir).is_some())
                .map(|(_, out, root)| (out.clone(), root.clone()))
                .collect();
            config.packages.entry(name).or_default().push(pkg);
        }
        for (file, _) in &parsed {
            let name = posix::basename(file);
            if name != "tsconfig.json" && name != "jsconfig.json" {
                continue;
            }
            let dir = posix::dirname(file);
            // A folder with both: TypeScript reads the tsconfig.
            if name == "jsconfig.json"
                && by_path.contains_key(posix::join(&[dir.as_str(), "tsconfig.json"]).as_str())
            {
                continue;
            }
            let paths = compiler_paths(file, &by_path, &mut HashSet::new());
            config.configs.insert(dir, paths);
        }
        config
    }

    /// The text of each go.mod, by its path.
    pub fn go_modules(&self) -> &HashMap<String, String> {
        &self.go_modules
    }

    /// The text of each Cargo.toml, by its path.
    pub fn cargo_manifests(&self) -> &HashMap<String, String> {
        &self.cargo_manifests
    }

    /// The config that governs a file: the nearest folder above it with one.
    fn config_for(&self, from_file: &str) -> Option<&CompilerPaths> {
        let mut dir = posix::dirname(from_file);
        loop {
            if let Some(config) = self.configs.get(&dir) {
                return Some(config);
            }
            if dir == "." || dir == "/" || dir.is_empty() {
                return None;
            }
            dir = posix::dirname(&dir);
        }
    }

    /// Resolves a specifier that does not start with a dot.
    pub fn resolve(&self, from_file: &str, spec: &str, files: &HashSet<String>) -> ImportTarget {
        let mut local = false;
        if let Some(config) = self.config_for(from_file) {
            if let Some((targets, star)) = match_paths(&config.paths, spec) {
                local = true;
                for target in targets {
                    if let Some(file) = first_file(&replace_first_star(target, &star), files) {
                        return ImportTarget {
                            file: Some(file),
                            local,
                        };
                    }
                }
            }
            if let Some(base_url) = &config.base_url
                && let Some(file) = first_file(&posix::join(&[base_url.as_str(), spec]), files)
            {
                return ImportTarget {
                    file: Some(file),
                    local: true,
                };
            }
        }
        if let Some((pkg, subpath)) = self.package_named(from_file, spec) {
            return ImportTarget {
                file: package_file(pkg, &subpath, files),
                local: true,
            };
        }
        ImportTarget { file: None, local }
    }

    /// The package of the repo a specifier names, and the subpath of it. Of several with one name it is
    /// the innermost that holds the importing file, as a package's own name means itself inside it;
    /// from anywhere else it names none of them for sure.
    fn package_named(&self, from_file: &str, spec: &str) -> Option<(&RepoPackage, String)> {
        // A scoped name has two parts: @scope/name.
        let parts: Vec<&str> = spec.split('/').collect();
        let name_parts = if spec.starts_with('@') { 2 } else { 1 };
        if parts.len() < name_parts {
            return None;
        }
        let pkg = match &self.packages.get(&parts[..name_parts].join("/"))?[..] {
            [only] => only,
            several => several
                .iter()
                .filter(|p| below(from_file, &p.dir).is_some())
                .max_by_key(|p| p.dir.len())?,
        };
        Some((pkg, parts[name_parts..].join("/")))
    }
}

/// A config's baseUrl and paths, each from the nearest file in its `extends` chain that sets it.
fn compiler_paths(
    file: &str,
    parsed: &HashMap<&str, &JsValue>,
    seen: &mut HashSet<String>,
) -> CompilerPaths {
    seen.insert(file.to_string());
    let json = parsed.get(file).copied();
    let dir = posix::dirname(file);
    let mut inherited = CompilerPaths::default();
    let extends: Vec<String> = match json.and_then(|j| j.get("extends")) {
        Some(JsValue::Array(items)) => items
            .iter()
            .filter_map(JsValue::as_str)
            .map(str::to_string)
            .collect(),
        Some(JsValue::String(s)) => vec![s.clone()],
        _ => Vec::new(),
    };
    for parent in extends {
        // Only a config of the repo, named by a relative path, is followed; a package's config is not in the graph.
        if !parent.starts_with('.') {
            continue;
        }
        let named = if parent.ends_with(".json") {
            parent.clone()
        } else {
            format!("{parent}.json")
        };
        let parent_file = posix::normalize(&posix::join(&[dir.as_str(), named.as_str()]));
        if seen.contains(&parent_file) || !parsed.contains_key(parent_file.as_str()) {
            continue;
        }
        let from = compiler_paths(&parent_file, parsed, seen);
        inherited = CompilerPaths {
            base_url: from.base_url.or(inherited.base_url),
            paths: if from.paths.is_empty() {
                inherited.paths
            } else {
                from.paths
            },
            root_dir: from.root_dir.or(inherited.root_dir),
            out_dirs: or_each(from.out_dirs, inherited.out_dirs),
        };
    }
    let Some(options @ JsValue::Object(_)) = json.and_then(|j| j.get("compilerOptions")) else {
        return inherited;
    };
    let folder = |option: &str| {
        let written = options.get(option)?.as_str()?;
        let path = posix::normalize(&posix::join(&[dir.as_str(), written]));
        Some(path.strip_suffix('/').unwrap_or(&path).to_string())
    };
    let own_base = options
        .get("baseUrl")
        .and_then(JsValue::as_str)
        .map(|base| posix::normalize(&posix::join(&[dir.as_str(), base])));
    let mut result = CompilerPaths {
        base_url: own_base.or(inherited.base_url),
        paths: inherited.paths,
        root_dir: folder("rootDir").or(inherited.root_dir),
        out_dirs: or_each(
            [folder("outDir"), folder("declarationDir")],
            inherited.out_dirs,
        ),
    };
    if let Some(JsValue::Object(entries)) = options.get("paths") {
        // Paths are relative to baseUrl when there is one, else to the config that sets them.
        let root = result.base_url.clone().unwrap_or(dir);
        result.paths = entries
            .iter()
            .filter_map(|(pattern, targets)| match targets {
                JsValue::Array(items) => Some(PathPattern {
                    pattern: pattern.clone(),
                    targets: items
                        .iter()
                        .filter_map(JsValue::as_str)
                        .map(|t| posix::join(&[root.as_str(), t]))
                        .collect(),
                }),
                _ => None,
            })
            .collect();
    }
    result
}

/// Each of the first values, else the second one at its place.
fn or_each<T>(first: [Option<T>; 2], second: [Option<T>; 2]) -> [Option<T>; 2] {
    let [a, b] = first;
    let [c, d] = second;
    [a.or(c), b.or(d)]
}

/// The path of `path` inside the folder `dir`, both from the repo's top; None when it is not in it.
fn below<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    if dir == "." {
        return Some(path);
    }
    let rest = path.strip_prefix(dir)?;
    if rest.is_empty() {
        return Some(rest);
    }
    rest.strip_prefix('/')
}

/// The endings of the files a build writes for a script, longest first.
const BUILT_ENDINGS: [&str; 7] = [".d.ts", ".d.mts", ".d.cts", ".js", ".mjs", ".cjs", ".jsx"];

/// The source of the repo a file that a build of the package writes is made from, as TypeScript finds
/// it for a package that imports itself: the file at the same place under `rootDir`.
fn source_of(pkg: &RepoPackage, target: &str, files: &HashSet<String>) -> Option<String> {
    let path = posix::normalize(target);
    let stem = BUILT_ENDINGS
        .iter()
        .find_map(|ending| path.strip_suffix(ending))?;
    pkg.built.iter().find_map(|(out, root)| {
        let source = posix::join(&[root.as_str(), below(stem, out)?]);
        [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
            .iter()
            .map(|ending| format!("{source}{ending}"))
            .find(|file| files.contains(file))
    })
}

fn package_file(pkg: &RepoPackage, subpath: &str, files: &HashSet<String>) -> Option<String> {
    let first = |targets: &[String]| {
        let paths: Vec<String> = targets
            .iter()
            .map(|target| posix::join(&[pkg.dir.as_str(), target.as_str()]))
            .collect();
        let held = paths.iter().find_map(|path| first_file(path, files));
        held.or_else(|| paths.iter().find_map(|path| source_of(pkg, path, files)))
    };
    if subpath.is_empty() {
        return first(&pkg.entries)
            .or_else(|| first_file(&posix::join(&[pkg.dir.as_str(), "index"]), files));
    }
    let key = format!("./{subpath}");
    if let Some((_, targets)) = pkg.exports.iter().find(|(k, _)| *k == key) {
        return first(targets);
    }
    if let Some((targets, star)) = export_pattern(&pkg.exports, &key) {
        let targets: Vec<String> = targets.iter().map(|t| t.replace('*', star)).collect();
        let file = first(&targets);
        // A pattern may name only files a build writes, with no setting that says from what.
        if file.is_some() || targets.is_empty() {
            return file;
        }
    }
    first_file(&posix::join(&[pkg.dir.as_str(), subpath]), files)
}

/// The files of the `exports` pattern a subpath matches, as Node picks it: the one with the longest
/// text before its `*`, then the longest in all. With what the `*` stands for.
fn export_pattern<'a, 'k>(
    exports: &'a [(String, Vec<String>)],
    key: &'k str,
) -> Option<(&'a [String], &'k str)> {
    exports
        .iter()
        .filter_map(|(pattern, targets)| {
            let (before, after) = pattern.split_once('*')?;
            let star = key.strip_prefix(before)?.strip_suffix(after)?;
            let rank = (before.len(), pattern.len());
            (!star.is_empty()).then_some((rank, targets.as_slice(), star))
        })
        .max_by_key(|(rank, ..)| *rank)
        .map(|(_, targets, star)| (targets, star))
}

/// The `paths` pattern a specifier matches, as TypeScript picks it: an exact one first, else the
/// longest prefix before its `*`. Lengths are counted as JavaScript counts them, in UTF-16 units.
fn match_paths<'a>(paths: &'a [PathPattern], spec: &str) -> Option<(&'a [String], String)> {
    if let Some(exact) = paths
        .iter()
        .find(|p| !p.pattern.contains('*') && p.pattern == spec)
    {
        return Some((&exact.targets, String::new()));
    }
    let mut best: Option<(&[String], String, usize)> = None;
    for PathPattern { pattern, targets } in paths {
        let Some(star) = pattern.find('*') else {
            continue;
        };
        let prefix = &pattern[..star];
        let suffix = &pattern[star + 1..];
        if spec.len() >= prefix.len() + suffix.len()
            && spec.starts_with(prefix)
            && spec.ends_with(suffix)
            && best
                .as_ref()
                .is_none_or(|(_, _, longest)| prefix.len() > *longest)
        {
            best = Some((
                targets,
                spec[prefix.len()..spec.len() - suffix.len()].to_string(),
                prefix.len(),
            ));
        }
    }
    best.map(|(targets, star, _)| (targets, star))
}

/// `target.replace("*", star)`: the first `*` replaced, with the `$` patterns a JavaScript replacement string reads.
fn replace_first_star(target: &str, star: &str) -> String {
    let Some(at) = target.find('*') else {
        return target.to_string();
    };
    let (before, after) = (&target[..at], &target[at + 1..]);
    let mut replacement = String::new();
    let mut chars = star.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            replacement.push(c);
            continue;
        }
        match chars.peek() {
            Some('$') => {
                chars.next();
                replacement.push('$');
            }
            Some('&') => {
                chars.next();
                replacement.push('*');
            }
            Some('`') => {
                chars.next();
                replacement.push_str(before);
            }
            Some('\'') => {
                chars.next();
                replacement.push_str(after);
            }
            _ => replacement.push('$'),
        }
    }
    format!("{before}{replacement}{after}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(files: &[&str]) -> HashSet<String> {
        files.iter().map(|f| f.to_string()).collect()
    }

    #[test]
    fn config_paths_are_recognised() {
        for path in [
            "package.json",
            "crates/a/Cargo.toml",
            "a/tsconfig.json",
            "jsconfig.base.json",
            "x/tsconfig.app.json",
        ] {
            assert!(is_import_config_path(path), "{path}");
        }
        for path in [
            "tsconfig..json.x",
            "tsconfig.",
            "tsconfigjson",
            "a/tsconfig.json/b",
            "my-tsconfig.json",
        ] {
            assert!(!is_import_config_path(path), "{path}");
        }
        assert!(!is_import_config_path("tsconfig..json"));
        assert!(is_import_config_path("tsconfig...json"));
    }

    #[test]
    fn jsonc_takes_comments_and_trailing_commas() {
        let parsed = parse_jsonc("{ // a\n \"a\": \"x//y\", /* b */ \"c\": [1,], }").unwrap();
        assert_eq!(json::stringify(&parsed), r#"{"a":"x//y","c":[1]}"#);
        assert_eq!(parse_jsonc("{ nope"), None);
        assert_eq!(parse_jsonc("[1]"), None);
    }

    #[test]
    fn nearest_config_governs_and_duplicate_packages_resolve_neither() {
        let files = set(&["web/src/a.ts", "api/src/a.ts"]);
        let config = ImportConfig::new(&[
            (
                "web/tsconfig.json",
                r#"{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }"#,
            ),
            (
                "api/tsconfig.json",
                r#"{ "compilerOptions": { "baseUrl": "." } }"#,
            ),
        ]);
        assert_eq!(
            config
                .resolve("web/src/b.ts", "~/a", &files)
                .file
                .as_deref(),
            Some("web/src/a.ts")
        );
        assert_eq!(
            config.resolve("api/src/b.ts", "~/a", &files),
            ImportTarget {
                file: None,
                local: false
            }
        );
        assert_eq!(
            config
                .resolve("api/src/b.ts", "src/a", &files)
                .file
                .as_deref(),
            Some("api/src/a.ts")
        );
        let dup = ImportConfig::new(&[
            ("a/package.json", r#"{ "name": "dup", "main": "index.ts" }"#),
            ("b/package.json", r#"{ "name": "dup", "main": "index.ts" }"#),
        ]);
        assert_eq!(
            dup.resolve("c/x.ts", "dup", &set(&["a/index.ts", "b/index.ts"])),
            ImportTarget {
                file: None,
                local: false
            }
        );
    }

    #[test]
    fn a_package_s_own_name_leads_to_its_sources() {
        let package = r#"{ "name": "kit", "exports": {
            ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
            "./deep": { "import": { "types": "./dist/deep.d.cts", "workshop": "./src/deep.ts" } },
            "./own": { "workshop": "./src/own.ts", "types": "./gone/own.d.ts" },
            "./parts/*": "./src/parts/*.ts",
            "./parts/inner/*": "./src/inner/*.ts",
            "./parts/closed/*": null,
            "./gone": "./dist/gone.js"
        } }"#;
        let build = r#"{ "compilerOptions": { "rootDir": "./src/", "outDir": "./dist/" } }"#;
        let files = set(&[
            "src/index.ts",
            "src/deep.ts",
            "src/own.ts",
            "src/parts/a.ts",
            "src/parts/closed/b.ts",
            "src/inner/c.ts",
            "gone.ts",
        ]);
        let config = ImportConfig::new(&[
            ("package.json", package),
            (
                "tsconfig.build.json",
                r#"{ "extends": "./tsconfig.base.json" }"#,
            ),
            ("tsconfig.base.json", build),
        ]);
        for (spec, file) in [
            ("kit", Some("src/index.ts")),
            ("kit/deep", Some("src/deep.ts")),
            ("kit/own", Some("src/own.ts")),
            ("kit/parts/a", Some("src/parts/a.ts")),
            ("kit/parts/inner/c", Some("src/inner/c.ts")),
            ("kit/parts/closed/b", None),
            ("kit/gone", None),
        ] {
            let target = config.resolve("tests/use.ts", spec, &files);
            assert_eq!(target.file.as_deref(), file, "{spec}");
            assert!(target.local, "{spec}");
        }
        // With no setting that says where the build comes from, nothing is guessed.
        let unknown = ImportConfig::new(&[("package.json", package)]);
        assert_eq!(unknown.resolve("tests/use.ts", "kit", &files).file, None);
    }

    #[test]
    fn a_name_two_packages_have_is_each_one_s_own_inside_it() {
        let named = r#"{ "name": "app", "main": "index.ts" }"#;
        let config = ImportConfig::new(&[
            ("a/package.json", named),
            ("a/inner/package.json", named),
            ("b/package.json", named),
        ]);
        let files = set(&["a/index.ts", "a/inner/index.ts", "b/index.ts"]);
        for (from, file) in [
            ("a/x.ts", Some("a/index.ts")),
            ("a/inner/x.ts", Some("a/inner/index.ts")),
            ("b/x.ts", Some("b/index.ts")),
            ("bc/x.ts", None),
        ] {
            assert_eq!(config.resolve(from, "app", &files).file.as_deref(), file);
        }
    }

    #[test]
    fn a_folder_names_its_index_file_only() {
        let index_of = |folder: &str| INDEX_FILES.map(|index| format!("{folder}{index}")).to_vec();
        assert_eq!(file_candidates("src/shop/"), index_of("src/shop/"));
        // A folder's name is kept whole, a script ending included.
        assert_eq!(file_candidates("src/shop.js/"), index_of("src/shop.js/"));
        for root in [".", "./"] {
            assert_eq!(file_candidates(root), index_of(""), "{root}");
        }
        assert_eq!(file_candidates("src/shop")[0], "src/shop");
    }

    #[test]
    fn an_alias_that_ends_in_a_slash_names_a_folder() {
        let files = set(&["src/shop.ts", "src/shop/index.ts", "src/cart/index.ts"]);
        let config = ImportConfig::new(&[(
            "tsconfig.json",
            r##"{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], "#cart/": ["src/cart/"] } } }"##,
        )]);
        for (spec, file) in [
            ("@/shop", Some("src/shop.ts")),
            ("@/shop/", Some("src/shop/index.ts")),
            ("#cart/", Some("src/cart/index.ts")),
            ("src/shop/", Some("src/shop/index.ts")),
            ("@/gone/", None),
            ("@/../../", None),
        ] {
            let target = config.resolve("app/use.ts", spec, &files);
            assert_eq!(target.file.as_deref(), file, "{spec}");
            assert!(target.local, "{spec}");
        }
    }

    #[test]
    fn star_replacement_reads_dollar_patterns() {
        assert_eq!(replace_first_star("src/*/x/*", "a$$b"), "src/a$b/x/*");
        assert_eq!(replace_first_star("src/*", "$&"), "src/*");
    }
}
