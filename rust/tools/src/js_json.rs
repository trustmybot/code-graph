//! `JSON.parse` as the TypeScript half's runtime runs it (Bun, on JavaScriptCore): the value of a
//! JSON text, or the error message JavaScriptCore throws for one that is not JSON, word for word,
//! for an adapter that tells the user why a file it reads is not JSON. JavaScriptCore reads a token
//! ahead, so a token it cannot read is the error before any rule of the structure.
use code_graph_extract::MAX_DEPTH;
use serde_json::{Map, Value};

const PREFIX: &str = "JSON Parse error: ";

#[derive(Debug, PartialEq)]
enum Token {
    /// One of `[ ] { } : , . ( ) = ;`.
    Mark(char),
    Str(String),
    Num(Value),
    Literal(Value),
    Identifier(String),
    End,
}

struct Lexer {
    chars: Vec<char>,
    at: usize,
}

const fn is_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r')
}

const fn is_identifier(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

impl Lexer {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.chars.get(self.at + ahead).copied()
    }

    fn starts_with(&self, word: &str) -> bool {
        word.chars()
            .enumerate()
            .all(|(i, c)| self.peek(i) == Some(c))
    }

    fn next(&mut self) -> Result<Token, String> {
        while self.peek(0).is_some_and(is_space) {
            self.at += 1;
        }
        let Some(c) = self.peek(0) else {
            return Ok(Token::End);
        };
        match c {
            '[' | ']' | '{' | '}' | ':' | ',' | '.' | '(' | ')' | '=' | ';' => {
                self.at += 1;
                Ok(Token::Mark(c))
            }
            '"' => self.string(),
            '\'' => Err("Single quotes (') are not allowed in JSON".to_string()),
            '-' | '0'..='9' => self.number(),
            _ => {
                for (word, value) in [
                    ("true", Value::Bool(true)),
                    ("false", Value::Bool(false)),
                    ("null", Value::Null),
                ] {
                    if self.starts_with(word) {
                        self.at += word.len();
                        return Ok(Token::Literal(value));
                    }
                }
                if c.is_ascii_alphabetic() || c == '_' || c == '$' {
                    let start = self.at;
                    while self.peek(0).is_some_and(is_identifier) {
                        self.at += 1;
                    }
                    return Ok(Token::Identifier(
                        self.chars[start..self.at].iter().collect(),
                    ));
                }
                Err(format!("Unrecognized token '{c}'"))
            }
        }
    }

    fn string(&mut self) -> Result<Token, String> {
        const UNTERMINATED: &str = "Unterminated string";
        self.at += 1;
        let mut units: Vec<u16> = Vec::new();
        loop {
            let Some(c) = self.peek(0) else {
                return Err(UNTERMINATED.to_string());
            };
            self.at += 1;
            match c {
                '"' => return Ok(Token::Str(String::from_utf16_lossy(&units))),
                c if (c as u32) < 0x20 => return Err(UNTERMINATED.to_string()),
                '\\' => {
                    let Some(escape) = self.peek(0) else {
                        return Err(UNTERMINATED.to_string());
                    };
                    self.at += 1;
                    let unit = match escape {
                        '"' => '"' as u16,
                        '\\' => '\\' as u16,
                        '/' => '/' as u16,
                        'b' => 8,
                        'f' => 12,
                        'n' => 10,
                        'r' => 13,
                        't' => 9,
                        'u' => {
                            if self.chars.len() < self.at + 4 {
                                return Err("\\u must be followed by 4 hex digits".to_string());
                            }
                            let hex: String = self.chars[self.at..self.at + 4].iter().collect();
                            if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
                                return Err(format!("\"\\u{hex}\" is not a valid unicode escape"));
                            }
                            self.at += 4;
                            u16::from_str_radix(&hex, 16).expect("four hex digits")
                        }
                        other => return Err(format!("Invalid escape character {other}")),
                    };
                    units.push(unit);
                }
                c => {
                    let mut buffer = [0u16; 2];
                    units.extend_from_slice(c.encode_utf16(&mut buffer));
                }
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while self.peek(0).is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Result<Token, String> {
        let start = self.at;
        if self.peek(0) == Some('-') {
            self.at += 1;
            if !self.peek(0).is_some_and(|c| c.is_ascii_digit()) {
                return Err("Invalid number".to_string());
            }
        }
        if self.peek(0) == Some('0') {
            self.at += 1;
        } else {
            self.digits();
        }
        if self.peek(0) == Some('.') {
            self.at += 1;
            if self.digits() == 0 {
                return Err("Invalid digits after decimal point".to_string());
            }
        }
        if matches!(self.peek(0), Some('e' | 'E')) {
            let before = self.at;
            self.at += 1;
            if matches!(self.peek(0), Some('+' | '-')) {
                self.at += 1;
            }
            if self.digits() == 0 {
                // No digits after the indicator: the number ends before it.
                self.at = before;
            }
        }
        let text: String = self.chars[start..self.at].iter().collect();
        let value = text
            .parse::<i64>()
            .map(Value::from)
            .or_else(|_| text.parse::<f64>().map(Value::from))
            .unwrap_or(Value::Null);
        Ok(Token::Num(value))
    }
}

struct Parser {
    lexer: Lexer,
    /// How many arrays and objects are open.
    depth: usize,
}

impl Parser {
    fn value(&mut self, token: Token) -> Result<Value, String> {
        match token {
            Token::Mark('[') => self.nested(Self::array),
            Token::Mark('{') => self.nested(Self::object),
            Token::Mark(c) => Err(format!("Unexpected token '{c}'")),
            Token::Str(text) => Ok(Value::String(text)),
            Token::Num(value) | Token::Literal(value) => Ok(value),
            Token::Identifier(name) => Err(format!("Unexpected identifier \"{name}\"")),
            Token::End => Err("Unexpected EOF".to_string()),
        }
    }

    /// The array or object `read` gives, or why one nested too deeply is not read by recursion.
    fn nested(&mut self, read: fn(&mut Self) -> Result<Value, String>) -> Result<Value, String> {
        if self.depth == MAX_DEPTH {
            return Err(format!("nested deeper than {MAX_DEPTH} levels"));
        }
        self.depth += 1;
        let value = read(self);
        self.depth -= 1;
        value
    }

    fn array(&mut self) -> Result<Value, String> {
        let mut items = Vec::new();
        let mut token = self.lexer.next()?;
        if token == Token::Mark(']') {
            return Ok(Value::Array(items));
        }
        loop {
            items.push(self.value(token)?);
            match self.lexer.next()? {
                Token::Mark(',') => {
                    token = self.lexer.next()?;
                    if token == Token::Mark(']') {
                        return Err("Unexpected comma at the end of array expression".to_string());
                    }
                }
                Token::Mark(']') => return Ok(Value::Array(items)),
                _ => return Err("Expected ']'".to_string()),
            }
        }
    }

    fn object(&mut self) -> Result<Value, String> {
        let mut fields = Map::new();
        let mut token = self.lexer.next()?;
        if token == Token::Mark('}') {
            return Ok(Value::Object(fields));
        }
        let Token::Str(mut key) = token else {
            return Err("Expected '}'".to_string());
        };
        loop {
            if self.lexer.next()? != Token::Mark(':') {
                return Err("Expected ':' before value in object property definition".to_string());
            }
            token = self.lexer.next()?;
            let value = self.value(token)?;
            fields.insert(key, value);
            match self.lexer.next()? {
                Token::Mark(',') => match self.lexer.next()? {
                    Token::Str(next) => key = next,
                    _ => return Err("Property name must be a string literal".to_string()),
                },
                Token::Mark('}') => return Ok(Value::Object(fields)),
                _ => return Err("Expected '}'".to_string()),
            }
        }
    }
}

/// The value of a JSON text, or the message `JSON.parse` throws for it in the TypeScript half.
pub fn parse(text: &str) -> Result<Value, String> {
    let mut parser = Parser {
        lexer: Lexer {
            chars: text.chars().collect(),
            at: 0,
        },
        depth: 0,
    };
    let read = |parser: &mut Parser| -> Result<Value, String> {
        let first = parser.lexer.next()?;
        let value = parser.value(first)?;
        if parser.lexer.next()? != Token::End {
            return Err("Unable to parse JSON string".to_string());
        }
        Ok(value)
    };
    read(&mut parser).map_err(|why| format!("{PREFIX}{why}"))
}

#[cfg(test)]
mod tests {
    use super::parse;
    use code_graph_extract::{MAX_DEPTH, on_deep_stack};
    use serde_json::json;

    #[test]
    fn json_reads_as_its_value() {
        assert_eq!(
            parse(" [1, -2.5e3, \"a\\u00e9\\n\", true, null, {\"k\": []}] ").unwrap(),
            json!([1, -2500.0, "a\u{e9}\n", true, null, {"k": []}])
        );
    }

    #[test]
    fn text_that_is_not_json_has_javascriptcores_message() {
        for (text, message) in [
            ("[{", "Expected '}'"),
            ("", "Unexpected EOF"),
            ("x", "Unexpected identifier \"x\""),
            ("[1,]", "Unexpected comma at the end of array expression"),
            ("[1 2]", "Expected ']'"),
            ("\"abc", "Unterminated string"),
            (
                "{\"a\"",
                "Expected ':' before value in object property definition",
            ),
            ("{\"a\":1,}", "Property name must be a string literal"),
            ("-", "Invalid number"),
            ("1.", "Invalid digits after decimal point"),
            ("01", "Unable to parse JSON string"),
            ("1e", "Unable to parse JSON string"),
            ("[1e]", "Expected ']'"),
            ("[nulll]", "Expected ']'"),
            ("\"\\q\"", "Invalid escape character q"),
            ("\"\\u12\"", "\\u must be followed by 4 hex digits"),
            ("\"\\u00zz\"", "\"\\u00zz\" is not a valid unicode escape"),
            ("}", "Unexpected token '}'"),
            ("[.5]", "Unexpected token '.'"),
            ("[+1]", "Unrecognized token '+'"),
            ("['a']", "Single quotes (') are not allowed in JSON"),
            ("[1]\u{a0}", "Unrecognized token '\u{a0}'"),
        ] {
            assert_eq!(
                parse(text).unwrap_err(),
                format!("JSON Parse error: {message}"),
                "{text:?}"
            );
        }
    }

    #[test]
    fn text_nested_past_the_limit_is_an_error_on_the_stack_a_build_runs_on() {
        let nested = |levels: usize| "[".repeat(levels) + &"]".repeat(levels);
        let (at, past) = on_deep_stack(|| (parse(&nested(MAX_DEPTH)), parse(&nested(300_000))))
            .expect("a thread");
        assert!(at.is_ok());
        assert_eq!(
            past,
            Err("JSON Parse error: nested deeper than 1000 levels".into())
        );
    }
}
