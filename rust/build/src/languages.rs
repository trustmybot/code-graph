//! Which language module reads a file: each
//! module's Linguist names and the file endings that are its own, as LANGUAGES lists them, and the
//! rules that pick a module from the languages Linguist's rules leave a file.
use code_graph_linguist::{AttributeValue, Attributes, Linguist, base_name, extensions_of};
use serde::Serialize;

/// A language module, by the fields of `LanguageModule` (src/languages/contract.ts) that choose the
/// files it reads.
#[derive(Debug, Serialize)]
pub struct Module {
    pub name: &'static str,
    /// The languages of Linguist's list it reads, by Linguist's names.
    pub linguist: &'static [&'static str],
    /// The file endings that are its own, lower case with the dot; an ending belongs to one module.
    pub endings: &'static [&'static str],
    /// Dialects Linguist names apart that it reads too, in a file with one of its own endings.
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub dialects: &'static [&'static str],
    /// The ending of the files it keeps with no symbols, as declarationsOnly answers for them.
    #[serde(skip)]
    pub declarations_only: Option<&'static str>,
}

const fn module(
    name: &'static str,
    linguist: &'static [&'static str],
    endings: &'static [&'static str],
) -> Module {
    Module {
        name,
        linguist,
        endings,
        dialects: &[],
        declarations_only: None,
    }
}

/// The language modules, in the order a file's languages are matched against them.
pub const LANGUAGES: [Module; 23] = [
    module("typescript", &["TypeScript"], &[".ts", ".mts", ".cts"]),
    module("tsx", &["TSX"], &[".tsx"]),
    module(
        "javascript",
        &["JavaScript"],
        &[".js", ".mjs", ".cjs", ".jsx"],
    ),
    module("perl", &["Perl"], &[".pl", ".pm"]),
    module("bash", &["Shell"], &[".sh", ".bash"]),
    Module {
        // A `.pyi` stub declares what a module holds; python's STUB_EXTENSION.
        declarations_only: Some(".pyi"),
        ..module("python", &["Python"], &[".py"])
    },
    Module {
        // Linguist's names for the dialects of Postgres, SQL Server, Oracle and DB2.
        dialects: &["PLpgSQL", "TSQL", "PLSQL", "SQLPL"],
        ..module("sql", &["SQL"], &[".sql"])
    },
    module("go", &["Go"], &[".go"]),
    module("java", &["Java"], &[".java"]),
    module("c", &["C"], &[".c", ".cats", ".h", ".idc"]),
    module(
        "cpp",
        &["C++"],
        &[
            ".cpp", ".c++", ".cc", ".cp", ".cppm", ".cxx", ".h++", ".hh", ".hpp", ".hxx", ".inl",
            ".ino", ".ipp", ".ixx", ".re", ".tcc", ".tpp", ".txx",
        ],
    ),
    module("rust", &["Rust"], &[".rs"]),
    module("dotenv", &["Dotenv"], &[".env"]),
    module("ini", &["INI"], &[".ini", ".cfg"]),
    module(
        "json",
        &["JSON", "JSON with Comments"],
        &[".json", ".jsonc"],
    ),
    module("yaml", &["YAML"], &[".yml", ".yaml"]),
    module("toml", &["TOML"], &[".toml"]),
    module("css", &["CSS"], &[".css"]),
    module("html", &["HTML"], &[".html", ".htm"]),
    module("scss", &["SCSS"], &[".scss"]),
    module("less", &["Less"], &[".less"]),
    // Read for their `<style>` blocks alone.
    module("vue", &["Vue"], &[".vue"]),
    module("svelte", &["Svelte"], &[".svelte"]),
];

/// `languageOfLinguist`: the module that reads a language of Linguist's list, by its name.
fn language_of_linguist(name: &str) -> Option<&'static Module> {
    LANGUAGES.iter().find(|m| m.linguist.contains(&name))
}

/// `endingOwner`: the module that names a path's ending as its own, by its longest ending one names.
fn ending_owner(rel_path: &str) -> Option<&'static Module> {
    extensions_of(base_name(rel_path))
        .iter()
        .find_map(|ending| {
            LANGUAGES
                .iter()
                .find(|m| m.endings.contains(&ending.as_str()))
        })
}

/// `moduleReading`: the module that reads a file Linguist names `name`: its language's, or the one
/// whose dialect it is when the file's ending is that module's own.
fn module_reading(rel_path: &str, name: &str) -> Option<&'static Module> {
    language_of_linguist(name)
        .or_else(|| ending_owner(rel_path).filter(|owner| owner.dialects.contains(&name)))
}

/// `readingModule`: the module whose language a file is in, before declarationsOnly.
pub fn reading_module(rel_path: &str, languages: &[String]) -> Option<&'static Module> {
    if let [only] = languages {
        return module_reading(rel_path, only);
    }
    let owner = ending_owner(rel_path)?;
    languages
        .iter()
        .any(|name| module_reading(rel_path, name).is_some_and(|m| m.name == owner.name))
        .then_some(owner)
}

/// The module that reads a file Linguist names `languages`;
/// `None` too for a file its module keeps with no symbols.
pub fn module_of_languages(rel_path: &str, languages: &[String]) -> Option<&'static str> {
    let module = reading_module(rel_path, languages)?;
    let declarations = module
        .declarations_only
        .is_some_and(|ending| rel_path.ends_with(ending));
    (!declarations).then_some(module.name)
}

/// `fileLanguages`: a file's languages by Linguist's list and rules: the language a `.gitattributes`
/// file names for it, else what its name, its first line and the heuristics for its extension leave.
/// One answer differs from Linguist's: a file whose ending is a module's own is XML only when it
/// starts with `<`, since Linguist's rules for `.ts`, `.tsx` and `.rs` match a tag anywhere in code.
/// `text` is asked for only when the name does not decide; `None` answers by the name alone.
pub fn file_languages(
    linguist: &Linguist,
    rel_path: &str,
    text: Option<&mut dyn FnMut() -> String>,
    attributes: &Attributes,
) -> Vec<String> {
    if let Some(AttributeValue::Value(named)) = attributes.get("linguist-language")
        && let Some(name) = linguist.by_alias_name(named)
    {
        return vec![name.to_string()];
    }
    let Some(ask) = text else {
        return linguist.detect(rel_path, None);
    };
    let mut tag_first = None;
    let mut ask_and_look = || {
        let text = ask();
        tag_first = Some(starts_with_tag(&text));
        text
    };
    let languages = linguist.detect(rel_path, Some(&mut ask_and_look));
    if tag_first == Some(false)
        && languages == [XML]
        && let Some(owner) = ending_owner(rel_path)
    {
        return vec![owner.linguist[0].to_string()];
    }
    languages
}

/// Linguist's name for XML.
const XML: &str = "XML";

/// Whether a text's first character after a byte order mark and white space is `<`, as an XML
/// file's always is.
fn starts_with_tag(text: &str) -> bool {
    text.trim_start_matches(|c: char| c == '\u{feff}' || c.is_whitespace())
        .starts_with('<')
}

/// Languages Linguist types as markup that hold script, so their files count as code. Their module
/// reads the `<style>` blocks and not the script, so the script stays code no module reads.
const SCRIPT_MARKUP: [&str; 2] = ["Vue", "Svelte"];

/// `oneOf`: how a file Linguist's rules leave several languages is named.
fn one_of(languages: &[String]) -> String {
    format!("one of {}", languages.join(", "))
}

/// `unreadLanguage`: the language code-graph does not read that a file is in, from the languages
/// Linguist's rules leave it: `None` when a module reads the file's code, and for prose, data,
/// markup and files Linguist does not know.
pub fn unread_language(
    linguist: &Linguist,
    languages: &[String],
    rel_path: &str,
) -> Option<String> {
    let holds_script = |name: &String| SCRIPT_MARKUP.contains(&name.as_str());
    if languages.is_empty()
        || (reading_module(rel_path, languages).is_some() && !languages.iter().any(holds_script))
    {
        return None;
    }
    let is_code = |name: &String| {
        linguist
            .language(name)
            .is_some_and(|l| l.kind == "programming")
            || holds_script(name)
    };
    if !languages.iter().any(is_code) {
        return None;
    }
    Some(match languages {
        [only] => only.clone(),
        _ => one_of(languages),
    })
}

#[cfg(test)]
mod tests {
    use super::{LANGUAGES, file_languages, module_of_languages, unread_language};
    use code_graph_linguist::{AttributeValue, Attributes, linguist};

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// The languages of a file at `path` that holds `text`, with no `.gitattributes`.
    fn languages_of(path: &str, text: &str) -> Vec<String> {
        let mut ask = || text.to_string();
        file_languages(
            linguist().unwrap(),
            path,
            Some(&mut ask),
            &Attributes::new(),
        )
    }

    /// For each ending with an XML rule: a path, its module's language, and code that rule matches.
    const TAG_INSIDE_CODE: [(&str, &str, &str); 3] = [
        (
            "src/visit.ts",
            "TypeScript",
            "const seen = new Map<TS.Node, string>();\n",
        ),
        (
            "web/feed.tsx",
            "TSX",
            "export const head = `\n<?xml version=\"1.0\"?>\n`;\n",
        ),
        (
            "src/feed.rs",
            "Rust",
            "const HEAD: &str = \"\n<?xml version='1.0'?>\n\";\n",
        ),
    ];

    #[test]
    fn code_that_holds_a_tag_is_its_modules_language() {
        for (path, language, text) in TAG_INSIDE_CODE {
            let mut ask = || text.to_string();
            assert_eq!(
                linguist().unwrap().detect(path, Some(&mut ask)),
                ["XML"],
                "Linguist's own rule matches {path}"
            );
            assert_eq!(languages_of(path, text), [language]);
            assert_eq!(languages_of(path, &format!("\u{feff}\n{text}")), [language]);
        }
    }

    #[test]
    fn a_file_that_starts_with_a_tag_keeps_linguists_answer() {
        let declared = "<?xml version=\"1.0\"?>\n<!DOCTYPE TS>\n<TS version=\"2.1\"></TS>\n";
        for path in ["i18n/app_de.ts", "i18n/app_de.tsx", "i18n/app_de.rs"] {
            for lead in ["", "\u{feff}", "\n\n  ", "\u{feff}\r\n\t"] {
                assert_eq!(languages_of(path, &format!("{lead}{declared}")), ["XML"]);
            }
        }
        assert_eq!(languages_of("i18n/app_fr.ts", "<TS></TS>\n"), ["XML"]);
        // No module owns this ending, so Linguist's answer stands whatever the file starts with.
        assert_eq!(
            languages_of("lib/part.mod", "note\n<!ENTITY % part \"\">\n"),
            ["XML"]
        );
    }

    #[test]
    fn a_named_language_wins_over_the_text() {
        let mut attributes = Attributes::new();
        attributes.insert("linguist-language", AttributeValue::Value("XML".into()));
        for (path, _, text) in TAG_INSIDE_CODE {
            let mut ask = || text.to_string();
            assert_eq!(
                file_languages(linguist().unwrap(), path, Some(&mut ask), &attributes),
                ["XML"]
            );
        }
    }

    #[test]
    fn the_module_that_owns_the_ending_reads_an_undecided_file() {
        assert_eq!(
            module_of_languages("native/gauge.h", &names(&["C++", "C"])),
            Some("c")
        );
        assert_eq!(
            module_of_languages("native/gauge.hpp", &names(&["C", "C++"])),
            Some("cpp")
        );
        assert_eq!(
            module_of_languages("cgi/form.cgi", &names(&["Perl", "Python", "Shell"])),
            None
        );
    }

    #[test]
    fn a_dialect_keeps_its_module_in_its_own_ending() {
        assert_eq!(
            module_of_languages("db/fn.sql", &names(&["PLpgSQL"])),
            Some("sql")
        );
        assert_eq!(
            module_of_languages("db/fn.pgsql", &names(&["PLpgSQL"])),
            None
        );
    }

    #[test]
    fn a_stub_is_kept_with_no_symbols() {
        assert_eq!(
            module_of_languages("pkg/meter.pyi", &names(&["Python"])),
            None
        );
        assert_eq!(
            module_of_languages("pkg/meter.py", &names(&["Python"])),
            Some("python")
        );
    }

    #[test]
    fn each_ending_belongs_to_one_module() {
        let mut seen = std::collections::HashSet::new();
        for module in &LANGUAGES {
            for ending in module.endings {
                assert!(seen.insert(*ending), "{ending}");
            }
        }
    }

    #[test]
    fn code_no_module_reads_is_named() {
        let table = linguist().unwrap();
        assert_eq!(
            unread_language(table, &names(&["Ruby"]), "a.rb"),
            Some("Ruby".into())
        );
        assert_eq!(
            unread_language(table, &names(&["ECL", "ECLiPSe"]), "a.ecl"),
            Some("one of ECL, ECLiPSe".into())
        );
        assert_eq!(unread_language(table, &names(&["Markdown"]), "a.md"), None);
        assert_eq!(
            unread_language(table, &names(&["Vue"]), "a.vue"),
            Some("Vue".into())
        );
        assert_eq!(unread_language(table, &names(&["Go"]), "a.go"), None);
    }

    #[test]
    fn stylesheets_and_markup_with_style_blocks_have_a_module() {
        let table = linguist().unwrap();
        for (path, language, module) in [
            ("web/site.scss", "SCSS", "scss"),
            ("web/site.less", "Less", "less"),
            ("web/page.html", "HTML", "html"),
            ("web/Card.vue", "Vue", "vue"),
            ("web/Card.svelte", "Svelte", "svelte"),
        ] {
            assert_eq!(languages_of(path, ".a { top: 0 }\n"), [language]);
            assert_eq!(module_of_languages(path, &names(&[language])), Some(module));
        }
        // A component's script is still code that no module reads; a page's markup is not code.
        assert_eq!(
            unread_language(table, &names(&["Svelte"]), "web/Card.svelte"),
            Some("Svelte".into())
        );
        assert_eq!(
            unread_language(table, &names(&["HTML"]), "web/page.html"),
            None
        );
        assert_eq!(
            unread_language(table, &names(&["SCSS"]), "web/site.scss"),
            None
        );
    }
}
