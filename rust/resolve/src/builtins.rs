//! The methods a value of a JavaScript built-in type has, for name-based resolution of TypeScript
//! and JavaScript: a call of one on a local or a parameter goes to the runtime, not the repo, so its
//! state is external, as a call of a global such as `JSON.parse` is. The globals and their own
//! (static) members are src/languages/typescript/globals.ts's; the members their values have are
//! builtins.txt's, generated from the TypeScript compiler's default library by
//! tests/unit/native/builtins-list.test.ts, never written by hand.
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// Each built-in type with the set of its values' methods, read from builtins.txt.
static METHODS: LazyLock<HashMap<&'static str, HashSet<&'static str>>> = LazyLock::new(|| {
    include_str!("builtins.txt")
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            Some((words.next()?, words.collect()))
        })
        .collect()
});

/// Whether a value of the built-in type `type_name` has the method `method`.
pub fn has_method(type_name: &str, method: &str) -> bool {
    METHODS.get(type_name).is_some_and(|m| m.contains(method))
}

/// The built-in type a call's receiver, as the extractor writes it, is known to be: a type it is
/// annotated with (`Map<string, number>` is `Map`), or a literal of one (a string, a template, an
/// array, a regular expression, a number) or `String(...)`, when that literal is the whole
/// receiver. A member, an index or a call after it, `[a, b][0]` or `"a,b".split(",")[0]`, is a
/// value of no known type. None for any other receiver.
pub fn type_of_receiver(receiver: &str) -> Option<&'static str> {
    let receiver = receiver.trim();
    let text: Vec<char> = receiver.chars().collect();
    let whole = |end: Option<usize>| end == Some(text.len());
    let literal = match *text.first()? {
        '"' | '\'' | '`' if whole(literal_end(&text, 0)) => Some("String"),
        '[' if whole(group_end(&text, 0)) => Some("Array"),
        '/' if whole(regex_end(&text)) => Some("RegExp"),
        '0'..='9'
            if text
                .iter()
                .all(|c| c.is_ascii_digit() || *c == '.' || *c == '_') =>
        {
            Some("Number")
        }
        'S' if receiver.starts_with("String(") && whole(group_end(&text, "String".len())) => {
            Some("String")
        }
        _ => None,
    };
    if literal.is_some() {
        return literal;
    }
    let name = receiver.split('<').next().unwrap_or("").trim();
    METHODS.get_key_value(name).map(|(name, _)| *name)
}

/// Where the string or template literal opening at `start` ends: the index after its closing
/// quote, the code of a template's `${...}` skipped whole. None when it is not closed.
fn literal_end(text: &[char], start: usize) -> Option<usize> {
    let quote = text[start];
    let mut at = start + 1;
    while at < text.len() {
        match text[at] {
            '\\' => at += 2,
            c if c == quote => return Some(at + 1),
            '$' if quote == '`' && text.get(at + 1) == Some(&'{') => {
                at = group_end(text, at + 1)?;
            }
            _ => at += 1,
        }
    }
    None
}

/// Where the bracket, parenthesis or brace opening at `start` closes: the index after its match,
/// brackets and literals inside skipped whole. None when it is not closed.
fn group_end(text: &[char], start: usize) -> Option<usize> {
    let close = match text[start] {
        '[' => ']',
        '(' => ')',
        '{' => '}',
        _ => return None,
    };
    let mut at = start + 1;
    while at < text.len() {
        match text[at] {
            '"' | '\'' | '`' => at = literal_end(text, at)?,
            '[' | '(' | '{' => at = group_end(text, at)?,
            c if c == close => return Some(at + 1),
            _ => at += 1,
        }
    }
    None
}

/// Where the regular expression literal that `text` opens with ends: the index after its flags.
/// None when it is not one: unclosed, or a comment.
fn regex_end(text: &[char]) -> Option<usize> {
    if text.get(1).is_none_or(|c| *c == '/' || *c == '*') {
        return None;
    }
    let (mut at, mut in_class) = (1, false);
    while at < text.len() {
        match text[at] {
            '\\' => at += 1,
            '[' => in_class = true,
            ']' => in_class = false,
            '/' if !in_class => {
                let flags = text[at + 1..]
                    .iter()
                    .take_while(|c| c.is_ascii_alphabetic());
                return Some(at + 1 + flags.count());
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// Whether `path` is a TypeScript or JavaScript file, whose calls these methods are of.
pub fn is_script(path: &str) -> bool {
    const ENDINGS: [&str; 8] = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
    ENDINGS.iter().any(|ending| path.ends_with(ending))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_types_have_their_prototype_methods() {
        assert!(has_method("Map", "get"));
        assert!(has_method("Set", "add"));
        assert!(has_method("Array", "push"));
        assert!(has_method("Uint8Array", "subarray"));
        assert!(has_method("Uint8Array", "map"));
        assert!(has_method("Promise", "then"));
        assert!(!has_method("Map", "push"));
        assert!(!has_method("Database", "query"));
        assert_eq!(type_of_receiver("Map<string, number>"), Some("Map"));
        assert_eq!(type_of_receiver("\"a\""), Some("String"));
        assert_eq!(type_of_receiver("[1, 2]"), Some("Array"));
        assert_eq!(type_of_receiver("seen"), None);
        assert_eq!(type_of_receiver("Database"), None);
        assert!(is_script("src/a.ts") && is_script("b.mjs") && !is_script("c.py"));
    }

    #[test]
    fn a_receiver_is_a_literal_only_when_the_whole_of_it_is_one() {
        for (receiver, type_name) in [
            ("[1, 2]", "Array"),
            ("[[1], [a[0]]]", "Array"),
            ("\"x\"", "String"),
            ("'it\\'s'", "String"),
            ("\"a]\"", "String"),
            ("`t`", "String"),
            ("`a${b[0]}c`", "String"),
            ("`a${`b`}c`", "String"),
            ("/r/", "RegExp"),
            ("/a\\/[/]b/gi", "RegExp"),
            ("1.5", "Number"),
            ("String(x)", "String"),
            ("String(f(a)(b))", "String"),
        ] {
            assert_eq!(type_of_receiver(receiver), Some(type_name), "{receiver}");
        }
        // A member, an index or a call after the literal is a value of no known type.
        for receiver in [
            "[a, b][0]",
            "[a, b].map(f)",
            "\"a,b\".split(\",\")[0]",
            "\"a\".length",
            "`t`.x",
            "`a${b}`[0]",
            "/r/.source",
            "/r/g.exec(s)",
            "String(x)[0]",
            "String(x).y",
            "String(a)(b)",
            "1..toString()",
            "\"unclosed",
            "[unclosed",
        ] {
            assert_eq!(type_of_receiver(receiver), None, "{receiver}");
        }
    }
}
