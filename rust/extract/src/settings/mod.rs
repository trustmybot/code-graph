//! The settings formats the code graph reads (CODE_GRAPH.md, "Settings keys"), the Rust twin of
//! src/languages/settings: each key of a settings file is a `setting` node, with no value. A format
//! is one module here, over the shared keys.rs.
mod dotenv;
mod ini;
pub mod ini_reader;
mod json;
pub mod keys;
pub mod quoted;
mod toml;
mod yaml;

use crate::contract::Extraction;
use keys::SettingKey;

/// The names of the settings formats, as their TypeScript modules name them.
pub const FORMATS: [&str; 5] = ["dotenv", "ini", "json", "toml", "yaml"];

/// The extraction of the file at `rel_path` with text `src`, read as the settings format named
/// `language`: what `extractFile` in src/extract.ts gives for that format's module. An unknown
/// format is an error that names the formats.
pub fn extract_settings(language: &str, rel_path: &str, src: &str) -> Result<Extraction, String> {
    let keys: Vec<SettingKey> = match language {
        "dotenv" => dotenv::keys(rel_path, src)?,
        "ini" => ini::keys(src),
        "json" => json::keys(rel_path, src)?,
        "toml" => toml::keys(rel_path, src)?,
        "yaml" => yaml::keys(rel_path, src)?,
        _ => {
            return Err(format!(
                "no settings format named {language}; the formats are {}",
                FORMATS.join(", ")
            ));
        }
    };
    Ok(keys::extraction(rel_path, src, keys))
}

#[cfg(test)]
mod tests {
    use super::extract_settings;

    /// The names of a file's setting nodes, with each one's line and parent row.
    fn settings(language: &str, path: &str, src: &str) -> Vec<(String, u32, usize)> {
        let extraction = extract_settings(language, path, src).expect("a settings format");
        extraction.symbols[1..]
            .iter()
            .map(|s| {
                (
                    s.qualified_name.clone(),
                    s.start_line,
                    s.parent.expect("a parent"),
                )
            })
            .collect()
    }

    fn named(rows: &[(&str, u32, usize)]) -> Vec<(String, u32, usize)> {
        rows.iter()
            .map(|&(name, line, parent)| (name.to_string(), line, parent))
            .collect()
    }

    #[test]
    fn each_format_reads_its_keys_under_the_key_above() {
        let dotenv = settings("dotenv", ".env", "A=1\nexport B=2\nC = 3\n");
        assert_eq!(dotenv, named(&[("A", 1, 0), ("B", 2, 0)]));
        let ini = settings("ini", "x.ini", "[s]\nk = v\n");
        assert_eq!(ini, named(&[("s", 1, 0), ("s.k", 2, 1)]));
        let json = settings(
            "json",
            "x.json",
            "{\n  \"a\": { \"b\": [ { \"c\": 1 } ] }\n}\n",
        );
        assert_eq!(json, named(&[("a", 2, 0), ("a.b", 2, 1)]));
        let yaml = settings("yaml", "x.yaml", "a:\n  <<: *x\n  'b.c': 1\n");
        assert_eq!(yaml, named(&[("a", 1, 0), ("a.\"b.c\"", 3, 1)]));
        let toml = settings("toml", "x.toml", "[[t]]\nk = 1\n[t.u]\n[v]\nw.x = 2\n");
        assert_eq!(
            toml,
            named(&[("t", 1, 0), ("v", 4, 0), ("v.w", 5, 2), ("v.w.x", 5, 3)])
        );
    }

    #[test]
    fn an_unknown_format_names_the_formats() {
        assert_eq!(
            extract_settings("python", "x.py", "").unwrap_err(),
            "no settings format named python; the formats are dotenv, ini, json, toml, yaml"
        );
    }
}
