//! What Java declares for every program (src/languages/java/builtins.ts), read from that file
//! itself, which builtins.gen.ts writes from the JDK's own classes: both halves hold the same lists.
use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

use crate::contract::JavaName;

/// The text of src/languages/java/builtins.ts.
const SOURCE: &str = include_str!("../../../../src/languages/java/builtins.ts");

/// What a type declaration that names no supertype inherits from the one Java gives it (`INHERITED`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inherited {
    pub methods: Vec<String>,
    pub types: Vec<String>,
    pub fields: Vec<String>,
}

impl Inherited {
    /// Whether it holds a member of the name that `is`, what the name is by where it stands, may mean.
    pub fn has(&self, name: &str, is: JavaName) -> bool {
        let kinds: &[&Vec<String>] = match is {
            JavaName::Value => &[&self.types, &self.fields],
            JavaName::Constant => &[&self.fields],
            JavaName::Type => &[&self.types],
            JavaName::Method => &[&self.methods],
        };
        kinds.iter().any(|names| names.iter().any(|n| n == name))
    }
}

/// The lists of builtins.ts: `JAVA_LANG_TYPES`, and `INHERITED` by kind of declaration.
pub struct Builtins {
    pub java_lang_types: Vec<String>,
    pub inherited: BTreeMap<String, Inherited>,
}

pub static BUILTINS: LazyLock<Builtins> = LazyLock::new(|| parse(SOURCE));

/// `JAVA_LANG_TYPES` as a set.
pub static JAVA_LANG_TYPES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    BUILTINS
        .java_lang_types
        .iter()
        .map(String::as_str)
        .collect()
});

/// Each `new Set<string>([...])` of `line`, its JSON array read.
fn sets(line: &str) -> Vec<Vec<String>> {
    line.split("new Set<string>(")
        .skip(1)
        .map(|rest| {
            let end = rest
                .find("])")
                .map(|i| i + 1)
                .expect("a set's list closes with ])");
            serde_json::from_str(&rest[..end]).expect("a set's list is a JSON array of strings")
        })
        .collect()
}

fn parse(source: &str) -> Builtins {
    let mut java_lang_types = None;
    let mut inherited = BTreeMap::new();
    for line in source.lines() {
        if line.starts_with("export const JAVA_LANG_TYPES") {
            java_lang_types = sets(line).into_iter().next();
        } else if let Some((kind, rest)) = line.trim_start().split_once(": { methods: ") {
            let [methods, types, fields]: [Vec<String>; 3] = sets(rest)
                .try_into()
                .expect("an INHERITED entry holds methods, types and fields");
            inherited.insert(
                kind.to_string(),
                Inherited {
                    methods,
                    types,
                    fields,
                },
            );
        }
    }
    Builtins {
        java_lang_types: java_lang_types
            .expect("src/languages/java/builtins.ts holds JAVA_LANG_TYPES"),
        inherited,
    }
}

#[cfg(test)]
mod tests {
    use super::{BUILTINS, JAVA_LANG_TYPES};

    #[test]
    fn java_lang_and_each_kind_are_read() {
        assert!(JAVA_LANG_TYPES.contains("String"));
        assert!(JAVA_LANG_TYPES.contains("Object"));
        let kinds: Vec<&str> = BUILTINS.inherited.keys().map(String::as_str).collect();
        assert_eq!(
            kinds,
            ["annotation", "class", "enum", "interface", "record"]
        );
        assert!(
            BUILTINS.inherited["enum"]
                .methods
                .iter()
                .any(|m| m == "ordinal")
        );
        assert_eq!(BUILTINS.inherited["enum"].types, ["EnumDesc"]);
    }
}
