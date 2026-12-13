//! JSON and its values as JavaScript handles them, where an answer's text depends on it:
//! `JSON.parse` and the key order of the object it builds, `JSON.stringify`, `String(value)` and
//! truthiness. serde_json's own rules differ on number text (`1.0`, `1e21`) and on key order.
use crate::js_text::utf16_len;
use serde_json::{Map, Value};

/// `String(n)` for a JavaScript number: the shortest digits that read back as `n`, written as
/// ECMAScript's Number::toString writes them (no exponent from 1e-6 up to below 1e21).
pub fn number_text(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    if n < 0.0 {
        return format!("-{}", number_text(-n));
    }
    // Rust's `{:e}` writes the shortest round-trip digits, as JavaScript picks them.
    let scientific = format!("{n:e}");
    let (mantissa, exponent) = scientific
        .split_once('e')
        .expect("`{:e}` always writes an exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let exponent: i64 = exponent.parse().expect("`{:e}` writes a whole exponent");
    let k = digits.len() as i64;
    let point = exponent + 1;
    if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{whole}.{fraction}")
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let sign = if point - 1 < 0 { '-' } else { '+' };
        let (first, rest) = digits.split_at(1);
        let fraction = if rest.is_empty() {
            String::new()
        } else {
            format!(".{rest}")
        };
        format!("{first}{fraction}e{sign}{}", (point - 1).abs())
    }
}

/// `JSON.parse(text)`, or `None` when JavaScript would throw. An object's keys come in the order
/// JavaScript gives them: array indices first, ascending, then the rest as written, a repeated key
/// at its first place with its last value.
pub fn parse(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text).ok().map(js_key_order)
}

fn js_key_order(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(js_key_order).collect()),
        Value::Object(object) => {
            let mut indices = Vec::new();
            let mut names = Vec::new();
            for (key, child) in object {
                match array_index(&key) {
                    Some(index) => indices.push((index, key, js_key_order(child))),
                    None => names.push((key, js_key_order(child))),
                }
            }
            indices.sort_by_key(|(index, _, _)| *index);
            let mut ordered = Map::new();
            for (_, key, child) in indices {
                ordered.insert(key, child);
            }
            for (key, child) in names {
                ordered.insert(key, child);
            }
            Value::Object(ordered)
        }
        other => other,
    }
}

/// The key as an array index, which JavaScript orders before every other key: a whole number below
/// 2^32 - 1 written with no sign and no leading zero.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || !key.bytes().all(|b| b.is_ascii_digit())
        || (key.len() > 1 && key.starts_with('0'))
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

/// `JSON.stringify(value)`.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, &mut out);
    out
}

/// `JSON.stringify(value, null, indent)`: each item and key on a line of its own, `indent` deeper
/// than its container; an empty array or object stays `[]` or `{}`.
pub fn stringify_indented(value: &Value, indent: &str) -> String {
    let mut out = String::new();
    write_indented(value, indent, "", &mut out);
    out
}

fn write_indented(value: &Value, indent: &str, at: &str, out: &mut String) {
    let inner = format!("{at}{indent}");
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                out.push_str(if index > 0 { ",\n" } else { "\n" });
                out.push_str(&inner);
                write_indented(item, indent, &inner, out);
            }
            out.push('\n');
            out.push_str(at);
            out.push(']');
        }
        Value::Object(object) if !object.is_empty() => {
            out.push('{');
            for (index, (key, child)) in object.iter().enumerate() {
                out.push_str(if index > 0 { ",\n" } else { "\n" });
                out.push_str(&inner);
                write_string(key, out);
                out.push_str(": ");
                write_indented(child, indent, &inner, out);
            }
            out.push('\n');
            out.push_str(at);
            out.push('}');
        }
        other => write_json(other, out),
    }
}

/// The length of `JSON.stringify(value)` in UTF-16 code units, as JavaScript counts it.
pub fn stringify_len(value: &Value) -> usize {
    utf16_len(&stringify(value))
}

fn write_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            let n = n.as_f64().unwrap_or(f64::NAN);
            // JSON.stringify writes a number that is not finite as null.
            if n.is_finite() {
                out.push_str(&number_text(n));
            } else {
                out.push_str("null");
            }
        }
        Value::String(s) => write_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(item, out);
            }
            out.push(']');
        }
        Value::Object(object) => {
            out.push('{');
            for (index, (key, child)) in object.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_string(key, out);
                out.push(':');
                write_json(child, out);
            }
            out.push('}');
        }
    }
}

fn write_string(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/// `String(value)`, as a template literal writes it; `None` is `undefined`.
pub fn display(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => join(items, ","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// `items.join(separator)`: null and undefined items are empty.
pub fn join(items: &[Value], separator: &str) -> String {
    items
        .iter()
        .map(|item| match item {
            Value::Null => String::new(),
            item => display(Some(item)),
        })
        .collect::<Vec<_>>()
        .join(separator)
}

/// Whether JavaScript takes `value` as true in a condition; `None` is `undefined`.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::{display, number_text, parse, stringify, stringify_indented, truthy};
    use serde_json::json;

    #[test]
    fn numbers_read_as_javascript_writes_them() {
        assert_eq!(number_text(0.0), "0");
        assert_eq!(number_text(-0.0), "0");
        assert_eq!(number_text(1.0), "1");
        assert_eq!(number_text(20_000.0), "20000");
        assert_eq!(number_text(1.5), "1.5");
        assert_eq!(number_text(-2.25), "-2.25");
        assert_eq!(number_text(0.000_001), "0.000001");
        assert_eq!(number_text(0.000_000_1), "1e-7");
        assert_eq!(number_text(1e21), "1e+21");
        assert_eq!(number_text(123e20), "1.23e+22");
        assert_eq!(number_text(1e20), "100000000000000000000");
        assert_eq!(number_text(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(number_text(f64::NAN), "NaN");
    }

    #[test]
    fn stringify_matches_json_stringify() {
        let value = parse(r#"{"b":1.0,"a":[true,null,"x\"\\\n\u0001😀"],"2":{},"1":2e3}"#).unwrap();
        assert_eq!(
            stringify(&value),
            r#"{"1":2000,"2":{},"b":1,"a":[true,null,"x\"\\\n\u0001😀"]}"#
        );
    }

    #[test]
    fn stringify_indented_matches_json_stringify_with_an_indent() {
        let value = parse(r#"{"a":[1,{"b":null}],"c":{},"d":[],"e":"x"}"#).unwrap();
        assert_eq!(
            stringify_indented(&value, "  "),
            "{\n  \"a\": [\n    1,\n    {\n      \"b\": null\n    }\n  ],\n  \"c\": {},\n  \"d\": [],\n  \"e\": \"x\"\n}"
        );
        assert_eq!(stringify_indented(&parse("[]").unwrap(), "  "), "[]");
        assert_eq!(stringify_indented(&parse("2.0").unwrap(), "  "), "2");
    }

    #[test]
    fn a_repeated_key_keeps_its_first_place_and_its_last_value() {
        let value = parse(r#"{"a":1,"b":2,"a":3}"#).unwrap();
        assert_eq!(stringify(&value), r#"{"a":3,"b":2}"#);
    }

    #[test]
    fn keys_that_are_not_array_indices_keep_their_order() {
        let value = parse(r#"{"x":1,"01":2,"4294967295":3,"4294967294":4}"#).unwrap();
        assert_eq!(
            stringify(&value),
            r#"{"4294967294":4,"x":1,"01":2,"4294967295":3}"#
        );
    }

    #[test]
    fn display_and_truthiness_follow_javascript() {
        assert_eq!(display(None), "undefined");
        assert_eq!(display(Some(&json!(null))), "null");
        assert_eq!(display(Some(&json!([1, null, "a"]))), "1,,a");
        assert_eq!(display(Some(&json!({}))), "[object Object]");
        assert!(!truthy(Some(&json!(""))));
        assert!(!truthy(Some(&json!(0))));
        assert!(truthy(Some(&json!([]))));
        assert!(!truthy(None));
    }
}
