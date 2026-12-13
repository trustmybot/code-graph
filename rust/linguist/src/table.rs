//! `Linguist` of src/linguist/table.ts: Linguist's language list and its strategies, read from its
//! data files. Each rule is Linguist's, as table.ts applies it; like table.ts, it leaves out
//! Linguist's last step, a statistical guess from the file's text.
use crate::interpreter::interpreter_of;
use crate::js_regex::{self, compile};
use crate::text::{base_name, is_js_space, js_lowercase, utf16_prefix};
use fancy_regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use yaml_rust2::{Yaml, YamlLoader};

/// Linguist reads at most this much of a file's text for its heuristics, in UTF-16 code units as
/// the TypeScript slices it (heuristics.rb, HEURISTICS_CONSIDER_BYTES).
pub const HEURISTICS_CONSIDER: usize = 50 * 1024;

/// The text of Linguist's data files that code-graph reads.
pub struct LinguistTexts<'a> {
    pub languages: &'a str,
    pub heuristics: &'a str,
    pub generic: &'a str,
}

/// One language of Linguist's list, by the fields code-graph reads, in `LinguistLanguage`'s shape.
#[derive(Clone, Debug, Serialize)]
pub struct Language {
    pub name: String,
    /// Linguist's type: programming, data, markup or prose.
    #[serde(rename = "type")]
    pub kind: String,
    pub extensions: Vec<String>,
    pub filenames: Vec<String>,
    pub interpreters: Vec<String>,
    /// The names a `.gitattributes` file may give it by.
    pub aliases: Vec<String>,
}

/// A heuristic's test of a file's text.
#[derive(Clone)]
enum Test {
    /// Any of the patterns matches (Linguist's Regexp.union); none for an empty list.
    Any(Vec<Regex>),
    Not(Box<Test>),
    All(Vec<Test>),
    Always,
}

impl Test {
    fn passes(&self, text: &str) -> bool {
        match self {
            Test::Any(patterns) => patterns.iter().any(|p| js_regex::test(p, text)),
            Test::Not(test) => !test.passes(text),
            Test::All(tests) => tests.iter().all(|t| t.passes(text)),
            Test::Always => true,
        }
    }
}

struct Rule {
    languages: Vec<String>,
    /// `None` when its pattern is not one JavaScript evaluates as Ruby does.
    test: Option<Test>,
}

struct Disambiguation {
    extensions: Vec<String>,
    rules: Vec<Rule>,
}

fn fail(file: &str, why: &str) -> String {
    format!("Linguist's {file} could not be read: {why}")
}

fn parse_yaml(file: &str, text: &str) -> Result<Yaml, String> {
    let mut docs = YamlLoader::load_from_str(text).map_err(|e| fail(file, &e.to_string()))?;
    Ok(if docs.is_empty() {
        Yaml::Null
    } else {
        docs.swap_remove(0)
    })
}

/// The value at `key` of a mapping, `None` when the key is absent.
fn field<'y>(value: &'y Yaml, key: &str) -> Option<&'y Yaml> {
    value
        .as_hash()
        .and_then(|hash| hash.get(&Yaml::String(key.to_string())))
}

fn strings(file: &str, place: &str, value: Option<&Yaml>) -> Result<Vec<String>, String> {
    match value {
        None | Some(Yaml::Null) => Ok(Vec::new()),
        Some(Yaml::Array(items)) => items
            .iter()
            .map(|item| item.as_str().map(str::to_string))
            .collect::<Option<Vec<String>>>()
            .ok_or_else(|| fail(file, &format!("{place} is not a list of names"))),
        Some(_) => Err(fail(file, &format!("{place} is not a list of names"))),
    }
}

/// A mapping key as JavaScript names an object's key.
fn key_name(key: &Yaml) -> String {
    match key {
        Yaml::String(s) | Yaml::Real(s) => s.clone(),
        Yaml::Integer(i) => i.to_string(),
        Yaml::Boolean(b) => b.to_string(),
        _ => "null".to_string(),
    }
}

/// A pattern or a list of them, which Linguist joins into one: any of them matches.
fn pattern_test(file: &str, value: &Yaml) -> Result<Option<Test>, String> {
    let sources = match value.as_str() {
        Some(source) => vec![source.to_string()],
        None => strings(file, "a pattern", Some(value))?,
    };
    let compiled: Option<Vec<Regex>> = sources.iter().map(|s| compile(s)).collect();
    Ok(compiled.map(Test::Any))
}

fn rule_test(
    file: &str,
    rule: &Yaml,
    named: &HashMap<String, Option<Test>>,
) -> Result<Option<Test>, String> {
    if let Some(and) = field(rule, "and") {
        let Some(parts) = and.as_vec() else {
            return Err(fail(file, "an `and` rule is not a list"));
        };
        let mut tests = Vec::new();
        for part in parts {
            if part.as_hash().is_none() {
                return Err(fail(file, "an `and` rule's part is not a rule"));
            }
            tests.push(rule_test(file, part, named)?);
        }
        return Ok(tests
            .into_iter()
            .collect::<Option<Vec<Test>>>()
            .map(Test::All));
    }
    if let Some(pattern) = field(rule, "pattern") {
        return pattern_test(file, pattern);
    }
    if let Some(negative) = field(rule, "negative_pattern") {
        return Ok(pattern_test(file, negative)?.map(|t| Test::Not(Box::new(t))));
    }
    if let Some(name) = field(rule, "named_pattern") {
        return match name.as_str().and_then(|n| named.get(n)) {
            Some(test) => Ok(test.clone()),
            None => Err(fail(
                file,
                &format!("named pattern {} is not defined", js_string(name)),
            )),
        };
    }
    Ok(Some(Test::Always))
}

/// `String(value)` for the scalars an error names.
fn js_string(value: &Yaml) -> String {
    match value {
        Yaml::String(s) | Yaml::Real(s) => s.clone(),
        Yaml::Integer(i) => i.to_string(),
        Yaml::Boolean(b) => b.to_string(),
        Yaml::Null => "null".to_string(),
        _ => "[object Object]".to_string(),
    }
}

/// `extensionsOf`: a file's base name and its extensions, longest first: `a.d.ts` gives `.d.ts`
/// and `.ts`; `.bashrc` gives `.bashrc`.
pub fn extensions_of(base: &str) -> Vec<String> {
    let lower = js_lowercase(base);
    let segments: Vec<&str> = lower.split('.').skip(1).collect();
    (0..segments.len())
        .map(|at| format!(".{}", segments[at..].join(".")))
        .collect()
}

/// Of `found`, those in `candidates` when there are candidates (Linguist's `candidates & languages`).
fn narrow(candidates: &[String], found: &[String]) -> Vec<String> {
    if candidates.is_empty() {
        found.to_vec()
    } else {
        candidates
            .iter()
            .filter(|name| found.contains(name))
            .cloned()
            .collect()
    }
}

/// Linguist's list and its rules for telling languages apart.
pub struct Linguist {
    languages: Vec<Language>,
    by_name: HashMap<String, usize>,
    by_filename: HashMap<String, Vec<String>>,
    by_extension: HashMap<String, Vec<String>>,
    by_interpreter: HashMap<String, Vec<String>>,
    by_alias: HashMap<String, String>,
    generic: Vec<String>,
    disambiguations: Vec<Disambiguation>,
}

impl Linguist {
    /// Reads Linguist's data files; refused, naming the file, when one cannot be read.
    pub fn new(texts: &LinguistTexts) -> Result<Linguist, String> {
        const LANGUAGES: &str = "languages.yml";
        const HEURISTICS: &str = "heuristics.yml";
        let table = parse_yaml(LANGUAGES, texts.languages)?;
        let entries = match table.as_hash() {
            Some(hash) if !hash.is_empty() => hash,
            _ => return Err(fail(LANGUAGES, "it holds no languages")),
        };
        let mut linguist = Linguist {
            languages: Vec::new(),
            by_name: HashMap::new(),
            by_filename: HashMap::new(),
            by_extension: HashMap::new(),
            by_interpreter: HashMap::new(),
            by_alias: HashMap::new(),
            generic: Vec::new(),
            disambiguations: Vec::new(),
        };
        for (key, value) in entries {
            let name = key_name(key);
            let kind = match field(value, "type").and_then(Yaml::as_str) {
                Some(kind) => kind.to_string(),
                None => return Err(fail(LANGUAGES, &format!("{name} has no type"))),
            };
            let list =
                |what: &str| strings(LANGUAGES, &format!("{name}'s {what}"), field(value, what));
            let default_alias: String = js_lowercase(&name)
                .chars()
                .map(|c| if is_js_space(c) { '-' } else { c })
                .collect();
            let mut aliases = vec![default_alias];
            aliases.extend(list("aliases")?);
            let language = Language {
                name: name.clone(),
                kind,
                extensions: list("extensions")?,
                filenames: list("filenames")?,
                interpreters: list("interpreters")?,
                aliases,
            };
            linguist.add(language);
        }

        let generic = parse_yaml("generic.yml", texts.generic)?;
        if generic.as_hash().is_none() {
            return Err(fail("generic.yml", "it holds no extensions"));
        }
        linguist.generic = strings("generic.yml", "extensions", field(&generic, "extensions"))?
            .iter()
            .map(|e| js_lowercase(e))
            .collect();

        let heuristics = parse_yaml(HEURISTICS, texts.heuristics)?;
        let Some(entries) = field(&heuristics, "disambiguations").and_then(Yaml::as_vec) else {
            return Err(fail(HEURISTICS, "it holds no disambiguations"));
        };
        let mut named = HashMap::new();
        if let Some(patterns) = field(&heuristics, "named_patterns").and_then(Yaml::as_hash) {
            for (key, value) in patterns {
                named.insert(key_name(key), pattern_test(HEURISTICS, value)?);
            }
        }
        for entry in entries {
            let Some(rules) = field(entry, "rules").and_then(Yaml::as_vec) else {
                return Err(fail(HEURISTICS, "a disambiguation has no rules"));
            };
            let extensions = strings(
                HEURISTICS,
                "a disambiguation's extensions",
                field(entry, "extensions"),
            )?
            .iter()
            .map(|e| js_lowercase(e))
            .collect();
            let mut read = Vec::new();
            for rule in rules {
                if rule.as_hash().is_none() {
                    return Err(fail(HEURISTICS, "a rule is not a rule"));
                }
                let language = field(rule, "language");
                let languages = match language.and_then(Yaml::as_str) {
                    Some(name) => vec![name.to_string()],
                    None => strings(HEURISTICS, "a rule's language", language)?,
                };
                read.push(Rule {
                    languages,
                    test: rule_test(HEURISTICS, rule, &named)?,
                });
            }
            linguist.disambiguations.push(Disambiguation {
                extensions,
                rules: read,
            });
        }
        Ok(linguist)
    }

    fn add(&mut self, language: Language) {
        let name = language.name.clone();
        for filename in &language.filenames {
            self.by_filename
                .entry(filename.clone())
                .or_default()
                .push(name.clone());
        }
        for extension in &language.extensions {
            let names = self
                .by_extension
                .entry(js_lowercase(extension))
                .or_default();
            if !names.contains(&name) {
                names.push(name.clone());
            }
        }
        for interpreter in &language.interpreters {
            self.by_interpreter
                .entry(interpreter.clone())
                .or_default()
                .push(name.clone());
        }
        for alias in &language.aliases {
            self.by_alias.insert(js_lowercase(alias), name.clone());
        }
        match self.by_name.get(&name) {
            // A name listed twice keeps its first place and its last fields, as a JavaScript Map's set.
            Some(&at) => self.languages[at] = language,
            None => {
                self.by_name.insert(name, self.languages.len());
                self.languages.push(language);
            }
        }
    }

    /// Every language, in Linguist's list order.
    pub fn languages(&self) -> &[Language] {
        &self.languages
    }

    /// The language named `name`, or `None`.
    pub fn language(&self, name: &str) -> Option<&Language> {
        self.by_name.get(name).map(|&at| &self.languages[at])
    }

    /// `byAliasName`: the language a `.gitattributes` `linguist-language` value names, by its alias,
    /// as Linguist's Language.find_by_alias; `None` when none.
    pub fn by_alias_name(&self, value: &str) -> Option<&str> {
        let first = value.split(',').next().unwrap_or("");
        self.by_alias
            .get(&js_lowercase(value))
            .or_else(|| self.by_alias.get(&js_lowercase(first)))
            .map(String::as_str)
    }

    /// Language names in Linguist's list order, each once.
    fn sorted(&self, names: Vec<String>) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut unique: Vec<String> = names
            .into_iter()
            .filter(|name| seen.insert(name.clone()))
            .collect();
        unique.sort_by_key(|name| self.by_name.get(name).copied().unwrap_or(0));
        unique
    }

    /// `detect`: the languages of a file by Linguist's strategies, each narrowing the languages the
    /// one before left, the first that leaves one deciding: its file name, the interpreter its
    /// first line names, its extension (unless Linguist counts the extension too common to tell),
    /// then the heuristics for its extension. `text` is asked for only when its name leaves other
    /// than one language, at most once; with no text the name alone answers.
    pub fn detect(&self, rel_path: &str, text: Option<&mut dyn FnMut() -> String>) -> Vec<String> {
        let base = base_name(rel_path);
        let lower = js_lowercase(base);
        let mut source = text;
        let mut read: Option<String> = None;
        let mut text_of = |source: &mut Option<&mut dyn FnMut() -> String>| -> Option<String> {
            let ask = source.as_mut()?;
            Some(read.get_or_insert_with(ask).clone())
        };
        let mut left: Vec<String> = Vec::new();
        for strategy in 0..4 {
            let found = match strategy {
                0 => narrow(
                    &left,
                    self.by_filename.get(base).map_or(&[][..], Vec::as_slice),
                ),
                1 => match text_of(&mut source).and_then(|t| interpreter_of(&t)) {
                    None => Vec::new(),
                    Some(interpreter) => narrow(
                        &left,
                        self.by_interpreter
                            .get(&interpreter)
                            .map_or(&[][..], Vec::as_slice),
                    ),
                },
                2 => {
                    if self.generic.iter().any(|e| lower.ends_with(e.as_str())) {
                        left.clone()
                    } else {
                        let known = extensions_of(base)
                            .into_iter()
                            .find_map(|e| self.by_extension.get(&e));
                        narrow(&left, known.map_or(&[][..], Vec::as_slice))
                    }
                }
                _ => match text_of(&mut source) {
                    None => Vec::new(),
                    Some(text) => self.heuristic(&lower, &text),
                },
            };
            if found.len() == 1 {
                return found;
            }
            if found.len() > 1 {
                left = self.sorted(found);
            }
        }
        left
    }

    /// The answer of the first disambiguation for the file's extension: the languages of its first
    /// rule that matches. A rule whose pattern JavaScript cannot evaluate as Ruby does stops the
    /// search with no answer, so a later rule is never taken in its place.
    fn heuristic(&self, lower_name: &str, text: &str) -> Vec<String> {
        let Some(entry) = self.disambiguations.iter().find(|d| {
            d.extensions
                .iter()
                .any(|e| lower_name.ends_with(e.as_str()))
        }) else {
            return Vec::new();
        };
        let head = utf16_prefix(text, HEURISTICS_CONSIDER);
        for rule in &entry.rules {
            let Some(test) = &rule.test else {
                return Vec::new();
            };
            if test.passes(&head) {
                return rule
                    .languages
                    .iter()
                    .filter(|name| self.by_name.contains_key(*name))
                    .cloned()
                    .collect();
            }
        }
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::{Linguist, LinguistTexts};
    use crate::linguist;

    fn detect(path: &str, text: &str) -> Vec<String> {
        let mut ask = || text.to_string();
        linguist().unwrap().detect(path, Some(&mut ask))
    }

    #[test]
    fn linguists_order() {
        assert_eq!(
            detect("build/Makefile", "#!/usr/bin/env python3\n"),
            ["Makefile"]
        );
        assert_eq!(
            detect("tools/report.ts", "#!/usr/bin/env python3\n"),
            ["Python"]
        );
        assert_eq!(
            detect("tools/serve.js", "#!/usr/bin/env bun\n"),
            ["JavaScript"]
        );
        assert_eq!(detect("api/meter.proto", ""), ["Protocol Buffer"]);
        assert_eq!(
            detect("ios/Gauge.h", "@interface Gauge : NSObject\n@end\n"),
            ["Objective-C"]
        );
        assert_eq!(detect("lib/facts.ecl", "x\n"), ["ECL", "ECLiPSe"]);
        assert_eq!(
            detect("db/proc.sql", "CREATE PROCEDURE p AS\nGO\n"),
            ["TSQL"]
        );
    }

    #[test]
    fn the_name_alone_asks_for_no_text() {
        let table = linguist().unwrap();
        assert_eq!(table.detect("a/Gemfile", None), ["Ruby"]);
        assert!(table.detect("a.h", None).len() > 1);
        assert!(table.detect("notes.1", None).is_empty());
        let mut asked = 0;
        let mut ask = || {
            asked += 1;
            String::new()
        };
        table.detect("a/Gemfile", Some(&mut ask));
        assert_eq!(asked, 0);
    }

    #[test]
    fn an_alias_names_a_language() {
        let table = linguist().unwrap();
        assert_eq!(table.by_alias_name("python"), Some("Python"));
        assert_eq!(table.by_alias_name("C++,x"), Some("C++"));
        assert_eq!(table.by_alias_name("objective-c"), Some("Objective-C"));
        assert_eq!(table.by_alias_name("nothing-of-the-sort"), None);
    }

    #[test]
    fn a_rule_javascript_cannot_run_stops_the_search() {
        let table = Linguist::new(&LinguistTexts {
            languages: "Alpha:\n  type: programming\n  extensions: [\".zq\"]\nBeta:\n  type: programming\n  extensions: [\".zq\"]\n",
            heuristics: "disambiguations:\n- extensions: ['.zq']\n  rules:\n  - language: Alpha\n    pattern: '[[:alpha:]]+;'\n  - language: Beta\n",
            generic: "extensions: []\n",
        })
        .unwrap();
        let mut ask = || "abc;\n".to_string();
        assert_eq!(table.detect("x.zq", Some(&mut ask)), ["Alpha", "Beta"]);
    }

    #[test]
    fn a_list_that_cannot_be_read_names_its_file() {
        let error = Linguist::new(&LinguistTexts {
            languages: "Gauge: [",
            heuristics: "disambiguations: []\n",
            generic: "{}\n",
        })
        .err()
        .unwrap();
        assert!(error.contains("languages.yml"), "{error}");
    }
}
