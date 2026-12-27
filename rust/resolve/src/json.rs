//! JSON as JavaScript reads it: `JSON.parse` into a value whose objects keep their keys in the
//! order JavaScript gives them (index keys first, in ascending order, then the rest as written),
//! and `JSON.stringify` back. A tsconfig's `paths` and a package.json's `exports` are tried in
//! that order, so it is part of the answer.

use code_graph_extract::MAX_DEPTH;

/// A parsed JSON value. A string escape naming half a surrogate pair, which no Rust string can
/// hold, is read as U+FFFD.
#[derive(Debug, Clone, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    /// The keys in JavaScript's own order, each once.
    Object(Vec<(String, JsValue)>),
}

impl JsValue {
    /// The value of `key` when this is an object that has it.
    pub fn get(&self, key: &str) -> Option<&JsValue> {
        match self {
            Self::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// The items of the array this is, when it is one.
    pub fn as_array(&self) -> Option<&[JsValue]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    /// The string this is, when it is one.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s),
            _ => None,
        }
    }
}

/// `JSON.parse(text)`, or None where it throws, and for a value nested deeper than `MAX_DEPTH`.
pub fn parse(text: &str) -> Option<JsValue> {
    let mut parser = Parser {
        chars: text.chars().collect(),
        at: 0,
        depth: 0,
    };
    parser.space();
    let value = parser.value()?;
    parser.space();
    (parser.at == parser.chars.len()).then_some(value)
}

struct Parser {
    chars: Vec<char>,
    at: usize,
    /// How many arrays and objects are open.
    depth: usize,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(' ' | '\t' | '\n' | '\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, c: char) -> bool {
        if self.peek() == Some(c) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn word(&mut self, word: &str, value: JsValue) -> Option<JsValue> {
        for c in word.chars() {
            if !self.eat(c) {
                return None;
            }
        }
        Some(value)
    }

    fn value(&mut self) -> Option<JsValue> {
        match self.peek()? {
            '{' => self.nested(Self::object),
            '[' => self.nested(Self::array),
            '"' => self.string().map(JsValue::String),
            't' => self.word("true", JsValue::Bool(true)),
            'f' => self.word("false", JsValue::Bool(false)),
            'n' => self.word("null", JsValue::Null),
            _ => self.number(),
        }
    }

    /// The array or object `read` gives, or None for one nested too deeply to read by recursion.
    fn nested(&mut self, read: fn(&mut Self) -> Option<JsValue>) -> Option<JsValue> {
        if self.depth == MAX_DEPTH {
            return None;
        }
        self.depth += 1;
        let value = read(self);
        self.depth -= 1;
        value
    }

    fn object(&mut self) -> Option<JsValue> {
        self.at += 1;
        let mut entries: Vec<(String, JsValue)> = Vec::new();
        self.space();
        if !self.eat('}') {
            loop {
                self.space();
                if self.peek() != Some('"') {
                    return None;
                }
                let key = self.string()?;
                self.space();
                if !self.eat(':') {
                    return None;
                }
                self.space();
                let value = self.value()?;
                // A key written twice keeps its first place and its last value.
                match entries.iter_mut().find(|(k, _)| *k == key) {
                    Some(entry) => entry.1 = value,
                    None => entries.push((key, value)),
                }
                self.space();
                if self.eat('}') {
                    break;
                }
                if !self.eat(',') {
                    return None;
                }
            }
        }
        Some(JsValue::Object(js_key_order(entries)))
    }

    fn array(&mut self) -> Option<JsValue> {
        self.at += 1;
        let mut items = Vec::new();
        self.space();
        if self.eat(']') {
            return Some(JsValue::Array(items));
        }
        loop {
            self.space();
            items.push(self.value()?);
            self.space();
            if self.eat(']') {
                return Some(JsValue::Array(items));
            }
            if !self.eat(',') {
                return None;
            }
        }
    }

    fn hex4(&mut self) -> Option<u32> {
        let mut n = 0u32;
        for _ in 0..4 {
            n = n * 16 + self.peek()?.to_digit(16)?;
            self.at += 1;
        }
        Some(n)
    }

    fn string(&mut self) -> Option<String> {
        self.at += 1;
        let mut out = String::new();
        loop {
            let c = self.peek()?;
            self.at += 1;
            match c {
                '"' => return Some(out),
                '\\' => {
                    let e = self.peek()?;
                    self.at += 1;
                    match e {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\u{8}'),
                        'f' => out.push('\u{c}'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            let unit = self.hex4()?;
                            out.push(self.code_point(unit));
                        }
                        _ => return None,
                    }
                }
                c if (c as u32) < 0x20 => return None,
                c => out.push(c),
            }
        }
    }

    /// The character a `\u` escape names, joined with a low surrogate escape right after a high one.
    fn code_point(&mut self, unit: u32) -> char {
        if (0xD800..0xDC00).contains(&unit)
            && self.chars.get(self.at) == Some(&'\\')
            && self.chars.get(self.at + 1) == Some(&'u')
        {
            let back = self.at;
            self.at += 2;
            match self.hex4() {
                Some(low) if (0xDC00..0xE000).contains(&low) => {
                    return char::from_u32(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00))
                        .unwrap_or('\u{FFFD}');
                }
                _ => self.at = back,
            }
        }
        char::from_u32(unit).unwrap_or('\u{FFFD}')
    }

    fn number(&mut self) -> Option<JsValue> {
        let start = self.at;
        self.eat('-');
        match self.peek()? {
            '0' => self.at += 1,
            '1'..='9' => self.digits(),
            _ => return None,
        }
        if self.eat('.') {
            if !self.peek()?.is_ascii_digit() {
                return None;
            }
            self.digits();
        }
        if matches!(self.peek(), Some('e' | 'E')) {
            self.at += 1;
            if !self.eat('+') {
                self.eat('-');
            }
            if !self.peek()?.is_ascii_digit() {
                return None;
            }
            self.digits();
        }
        let text: String = self.chars[start..self.at].iter().collect();
        text.parse().ok().map(JsValue::Number)
    }

    fn digits(&mut self) {
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
    }
}

/// Whether a key is an array index, which JavaScript lists before every other key.
fn index_key(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|&n| n != u32::MAX)
}

fn js_key_order(entries: Vec<(String, JsValue)>) -> Vec<(String, JsValue)> {
    let (mut indexes, rest): (Vec<_>, Vec<_>) = entries
        .into_iter()
        .partition(|(k, _)| index_key(k).is_some());
    indexes.sort_by_key(|(k, _)| index_key(k));
    indexes.extend(rest);
    indexes
}

/// `JSON.stringify(value)`.
pub fn stringify(value: &JsValue) -> String {
    let mut out = String::new();
    write_value(value, &mut out);
    out
}

fn write_value(value: &JsValue, out: &mut String) {
    match value {
        JsValue::Null => out.push_str("null"),
        JsValue::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        JsValue::Number(n) => out.push_str(&js_number(*n)),
        JsValue::String(s) => {
            out.push_str(&serde_json::to_string(s).expect("a string always serializes"))
        }
        JsValue::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        JsValue::Object(entries) => {
            out.push('{');
            for (i, (key, item)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("a string always serializes"));
                out.push(':');
                write_value(item, out);
            }
            out.push('}');
        }
    }
}

/// A number as JavaScript writes it: plain between 1e-6 and 1e21, else with an exponent.
fn js_number(n: f64) -> String {
    if !n.is_finite() {
        return "null".to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    let magnitude = n.abs();
    if (1e-6..1e21).contains(&magnitude) {
        return format!("{n}");
    }
    let written = format!("{n:e}");
    match written.split_once('e') {
        Some((digits, exponent)) if !exponent.starts_with('-') => format!("{digits}e+{exponent}"),
        _ => written,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_nested_past_the_limit_is_none() {
        let arrays = |n: usize| "[".repeat(n) + &"]".repeat(n);
        let objects = |n: usize| "{\"a\":".repeat(n) + "1" + &"}".repeat(n);
        assert!(parse(&arrays(MAX_DEPTH)).is_some());
        assert!(parse(&objects(MAX_DEPTH)).is_some());
        assert_eq!(parse(&arrays(MAX_DEPTH + 1)), None);
        assert_eq!(parse(&objects(300_000)), None);
        // Values side by side are not nested.
        let wide = format!("[{}1]", "[],".repeat(MAX_DEPTH * 2));
        assert!(parse(&wide).is_some());
    }

    #[test]
    fn parses_as_javascript_does() {
        assert_eq!(parse("{nope"), None);
        assert_eq!(parse("[1,]"), None);
        assert_eq!(parse(" 1 "), Some(JsValue::Number(1.0)));
        assert_eq!(
            parse("\"\\ud83d\\ude00\"").unwrap().as_str(),
            Some("\u{1F600}")
        );
        assert_eq!(
            stringify(&parse(r#"{"b":1,"2":2,"a":3,"1":4,"b":5}"#).unwrap()),
            r#"{"1":4,"2":2,"b":5,"a":3}"#
        );
        assert_eq!(
            stringify(&parse("[1e21, 1.5, -0, 1e-7, 100]").unwrap()),
            "[1e+21,1.5,0,1e-7,100]"
        );
    }
}
