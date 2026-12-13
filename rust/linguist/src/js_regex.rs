//! A heuristic's pattern as table.ts compiles it: Linguist writes Ruby patterns; table.ts refuses
//! the Ruby syntax JavaScript would misread, writes Ruby's `\A`, `\z`, `\Z` and `\h` as JavaScript,
//! and compiles the rest with the flags `mu`, so a pattern JavaScript refuses gives no answer. Here
//! the same JavaScript pattern is checked against JavaScript's grammar for the `u` flag and written
//! as a fancy-regex pattern that matches what JavaScript's matches: its `.`, `^`, `$`, `\s`, `\w`,
//! `\d` and `\b` spelled out, since Rust's differ.
use fancy_regex::{Regex, RegexBuilder};
use std::sync::LazyLock;

/// table.ts's RUBY_ONLY: a POSIX bracket class, a class intersection, and an inline `m` flag.
static RUBY_ONLY: LazyLock<Vec<regex::Regex>> = LazyLock::new(|| {
    [
        r"\[:\^?[a-z]+:\]",
        r"&&",
        r"\(\?[a-z]*m[a-z]*(?:-[a-z]*)?[:)]",
        r"\(\?[a-z]*-[a-z]*m[a-z]*[:)]",
    ]
    .iter()
    .map(|p| regex::Regex::new(p).expect("RUBY_ONLY compiles"))
    .collect()
});

/// How long a match may backtrack before it counts as no match; JavaScript has no such limit, so
/// it is set far above what Linguist's patterns take on a heuristic's 50 KiB.
const BACKTRACK_LIMIT: usize = 100_000_000;

/// A Ruby pattern as JavaScript evaluates it, or `None` when table.ts's `compile` gives null.
pub(crate) fn compile(source: &str) -> Option<Regex> {
    if RUBY_ONLY.iter().any(|ruby| ruby.is_match(source)) {
        return None;
    }
    let rust = to_rust(&translate(source))?;
    RegexBuilder::new(&rust)
        .backtrack_limit(BACKTRACK_LIMIT)
        .build()
        .ok()
}

/// Whether the pattern matches somewhere in `text`; a match past the backtrack limit does not.
pub(crate) fn test(regex: &Regex, text: &str) -> bool {
    regex.is_match(text).unwrap_or(false)
}

/// table.ts's `translate`: Ruby's `\A`, `\z`, `\Z` and `\h` as the JavaScript that means the same;
/// `\h` inside a class is its digits.
fn translate(source: &str) -> String {
    let mut out = String::new();
    let mut in_class = false;
    let mut chars = source.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\'
            && let Some(next) = chars.next()
        {
            let js = match next {
                'A' => Some(r"(?<![\s\S])"),
                'z' => Some(r"(?![\s\S])"),
                'Z' => Some(r"(?=\n?(?![\s\S]))"),
                'h' => Some("[0-9a-fA-F]"),
                _ => None,
            };
            match js {
                None => {
                    out.push(c);
                    out.push(next);
                }
                Some(js) if !in_class => out.push_str(js),
                Some(_) if next == 'h' => out.push_str("0-9a-fA-F"),
                Some(_) => {
                    out.push(c);
                    out.push(next);
                }
            }
            continue;
        }
        if c == '[' && !in_class {
            in_class = true;
        } else if c == ']' && in_class {
            in_class = false;
        }
        out.push(c);
    }
    out
}

/// JavaScript's line terminators, which its `.` does not match and its `^` and `$` stop at.
const LINE_ENDS: &str = r"\x{A}\x{D}\x{2028}\x{2029}";
/// JavaScript's `\s`.
const SPACE: &str = r"\x{9}-\x{D}\x{20}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";
/// JavaScript's `\w` with the `u` flag: ASCII. Under `i`, Rust's case folding adds U+017F and
/// U+212A to it, as JavaScript's `iu` does.
const WORD: &str = "0-9A-Za-z_";
const DIGIT: &str = "0-9";
const ANY: &str = r"[\x{0}-\x{10FFFF}]";
const NOTHING: &str = r"[^\x{0}-\x{10FFFF}]";

/// The characters JavaScript allows escaped as themselves under the `u` flag.
const SYNTAX: &str = "^$\\.*+?()[]{}|/";

/// A class escape's characters as a Rust class.
fn class_escape(c: char) -> Option<String> {
    let (body, negated) = match c {
        'd' => (DIGIT, false),
        'D' => (DIGIT, true),
        'w' => (WORD, false),
        'W' => (WORD, true),
        's' => (SPACE, false),
        'S' => (SPACE, true),
        _ => return None,
    };
    Some(format!("[{}{body}]", if negated { "^" } else { "" }))
}

fn literal(c: char) -> String {
    if c.is_ascii_alphanumeric() {
        c.to_string()
    } else {
        format!(r"\x{{{:X}}}", c as u32)
    }
}

/// One item of a class: a character, or a set an escape names.
enum ClassAtom {
    Char(char),
    Set(String),
}

struct Parser {
    chars: Vec<char>,
    at: usize,
    out: String,
    groups: usize,
    names: Vec<String>,
    dot_all: bool,
}

type Step = Result<(), ()>;

/// The JavaScript pattern, compiled with the flags `mu`, as a fancy-regex pattern, or `None` when
/// JavaScript refuses it.
fn to_rust(js: &str) -> Option<String> {
    let chars: Vec<char> = js.chars().collect();
    let (groups, names) = count_groups(&chars)?;
    let mut parser = Parser {
        chars,
        at: 0,
        out: String::new(),
        groups,
        names,
        dot_all: false,
    };
    parser.disjunction().ok()?;
    (parser.at == parser.chars.len()).then_some(parser.out)
}

/// The capturing groups of the pattern and their names; `None` when a name is given twice.
fn count_groups(chars: &[char]) -> Option<(usize, Vec<String>)> {
    let mut groups = 0;
    let mut names = Vec::new();
    let mut in_class = false;
    let mut at = 0;
    while at < chars.len() {
        match chars[at] {
            '\\' => at += 1,
            '[' if !in_class => in_class = true,
            ']' if in_class => in_class = false,
            '(' if !in_class => {
                if chars.get(at + 1) != Some(&'?') {
                    groups += 1;
                } else if chars.get(at + 2) == Some(&'<')
                    && !matches!(chars.get(at + 3), Some('=' | '!'))
                {
                    groups += 1;
                    let name: String = chars[at + 3..].iter().take_while(|c| **c != '>').collect();
                    if names.contains(&name) {
                        return None;
                    }
                    names.push(name);
                }
            }
            _ => {}
        }
        at += 1;
    }
    Some((groups, names))
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn peek_at(&self, ahead: usize) -> Option<char> {
        self.chars.get(self.at + ahead).copied()
    }

    fn eat(&mut self, text: &str) -> bool {
        let wanted: Vec<char> = text.chars().collect();
        if self.chars[self.at..].starts_with(&wanted) {
            self.at += wanted.len();
            true
        } else {
            false
        }
    }

    fn disjunction(&mut self) -> Step {
        self.alternative()?;
        while self.peek() == Some('|') {
            self.at += 1;
            self.out.push('|');
            self.alternative()?;
        }
        Ok(())
    }

    fn alternative(&mut self) -> Step {
        while let Some(c) = self.peek() {
            if c == '|' || c == ')' {
                break;
            }
            self.term()?;
        }
        Ok(())
    }

    /// Whether a quantifier starts here: after an assertion, JavaScript's `u` flag refuses one.
    fn at_quantifier(&self) -> bool {
        matches!(self.peek(), Some('*' | '+' | '?' | '{'))
    }

    fn assertion_ends(&self) -> Step {
        if self.at_quantifier() {
            Err(())
        } else {
            Ok(())
        }
    }

    fn term(&mut self) -> Step {
        let line_start = format!("(?<![^{LINE_ENDS}])");
        let line_end = format!("(?![^{LINE_ENDS}])");
        let word = format!("[{WORD}]");
        if self.eat("^") {
            self.out.push_str(&line_start);
            return self.assertion_ends();
        }
        if self.eat("$") {
            self.out.push_str(&line_end);
            return self.assertion_ends();
        }
        if self.eat("\\b") {
            self.out
                .push_str(&format!("(?:(?<={word})(?!{word})|(?<!{word})(?={word}))"));
            return self.assertion_ends();
        }
        if self.eat("\\B") {
            self.out
                .push_str(&format!("(?:(?<={word})(?={word})|(?<!{word})(?!{word}))"));
            return self.assertion_ends();
        }
        for look in ["(?=", "(?!", "(?<=", "(?<!"] {
            if self.eat(look) {
                self.out.push_str(look);
                self.group_body()?;
                return self.assertion_ends();
            }
        }
        self.atom()?;
        self.quantifier()
    }

    /// A group's body and its closing parenthesis, with the flags it changes undone after it.
    fn group_body(&mut self) -> Step {
        let dot_all = self.dot_all;
        self.disjunction()?;
        self.dot_all = dot_all;
        if !self.eat(")") {
            return Err(());
        }
        self.out.push(')');
        Ok(())
    }

    fn quantifier(&mut self) -> Step {
        match self.peek() {
            Some(c @ ('*' | '+' | '?')) => {
                self.at += 1;
                self.out.push(c);
            }
            Some('{') => {
                self.at += 1;
                let low = self.digits().ok_or(())?;
                let mut text = format!("{{{low}");
                if self.eat(",") {
                    text.push(',');
                    if let Some(high) = self.digits() {
                        if high < low {
                            return Err(());
                        }
                        text.push_str(&high.to_string());
                    }
                }
                if !self.eat("}") {
                    return Err(());
                }
                text.push('}');
                self.out.push_str(&text);
            }
            _ => return Ok(()),
        }
        if self.eat("?") {
            self.out.push('?');
        }
        Ok(())
    }

    fn digits(&mut self) -> Option<u64> {
        let start = self.at;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
        let text: String = self.chars[start..self.at].iter().collect();
        if text.is_empty() {
            return None;
        }
        Some(text.parse().unwrap_or(u64::MAX))
    }

    fn atom(&mut self) -> Step {
        let Some(c) = self.peek() else {
            return Err(());
        };
        match c {
            '.' => {
                self.at += 1;
                if self.dot_all {
                    self.out.push_str(ANY);
                } else {
                    self.out.push_str(&format!("[^{LINE_ENDS}]"));
                }
                Ok(())
            }
            '(' => self.group(),
            '[' => self.class(),
            '\\' => self.atom_escape(),
            '*' | '+' | '?' | '{' | '}' | ']' | ')' => Err(()),
            _ => {
                self.at += 1;
                self.out.push_str(&literal(c));
                Ok(())
            }
        }
    }

    fn group(&mut self) -> Step {
        if self.eat("(?:") {
            self.out.push_str("(?:");
            return self.group_body();
        }
        if self.eat("(?<") {
            let start = self.at;
            while self.peek().is_some_and(|c| c != '>') {
                self.at += 1;
            }
            let name: String = self.chars[start..self.at].iter().collect();
            let mut letters = name.chars();
            let valid = letters
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
                && letters.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$');
            if !valid || !self.eat(">") {
                return Err(());
            }
            self.out
                .push_str(&format!("(?<{}>", name.replace('$', "_S_")));
            return self.group_body();
        }
        if self.eat("(?") {
            return self.modifiers();
        }
        self.at += 1;
        self.out.push('(');
        self.group_body()
    }

    /// `(?i:…)`, `(?-i:…)` and their kin, as JavaScript's modifiers allow them: flags of `ims`,
    /// none twice, none both added and removed.
    fn modifiers(&mut self) -> Step {
        let mut added = String::new();
        let mut removed = String::new();
        let mut minus = false;
        loop {
            match self.peek() {
                Some('-') if !minus => minus = true,
                Some(':') => break,
                Some(f @ ('i' | 'm' | 's')) => {
                    if added.contains(f) || removed.contains(f) {
                        return Err(());
                    }
                    if minus { &mut removed } else { &mut added }.push(f);
                }
                _ => return Err(()),
            }
            self.at += 1;
        }
        self.at += 1;
        if minus && added.is_empty() && removed.is_empty() {
            return Err(());
        }
        let dot_all = self.dot_all;
        if added.contains('s') {
            self.dot_all = true;
        }
        if removed.contains('s') {
            self.dot_all = false;
        }
        let flags = match (added.contains('i'), removed.contains('i')) {
            (true, _) => "(?i:",
            (_, true) => "(?-i:",
            _ => "(?:",
        };
        self.out.push_str(flags);
        let body = self.group_body();
        self.dot_all = dot_all;
        body
    }

    fn atom_escape(&mut self) -> Step {
        self.at += 1;
        let Some(c) = self.peek() else {
            return Err(());
        };
        if let Some(set) = class_escape(c) {
            self.at += 1;
            self.out.push_str(&set);
            return Ok(());
        }
        if c.is_ascii_digit() && c != '0' {
            let number = self.digits().ok_or(())?;
            if number as usize > self.groups {
                return Err(());
            }
            self.out.push_str(&format!(r"(?:\{number})"));
            return Ok(());
        }
        if c == 'k' {
            self.at += 1;
            if !self.eat("<") {
                return Err(());
            }
            let start = self.at;
            while self.peek().is_some_and(|c| c != '>') {
                self.at += 1;
            }
            let name: String = self.chars[start..self.at].iter().collect();
            if !self.eat(">") || !self.names.contains(&name) {
                return Err(());
            }
            self.out
                .push_str(&format!(r"\k<{}>", name.replace('$', "_S_")));
            return Ok(());
        }
        if c == 'p' || c == 'P' {
            return self.property(c);
        }
        let ch = self.character_escape()?;
        match ch {
            Some(ch) => self.out.push_str(&literal(ch)),
            None => self.out.push_str(NOTHING),
        }
        Ok(())
    }

    /// `\p{…}` and `\P{…}`, handed to fancy-regex as they are.
    fn property(&mut self, c: char) -> Step {
        self.at += 1;
        if !self.eat("{") {
            return Err(());
        }
        let start = self.at;
        while self.peek().is_some_and(|c| c != '}') {
            self.at += 1;
        }
        let name: String = self.chars[start..self.at].iter().collect();
        if !self.eat("}") || name.is_empty() {
            return Err(());
        }
        self.out.push_str(&format!(r"\{c}{{{name}}}"));
        Ok(())
    }

    /// A character escape after its backslash: the character, `None` for a lone surrogate, which no
    /// Rust text holds; an escape JavaScript's `u` flag refuses is an error.
    fn character_escape(&mut self) -> Result<Option<char>, ()> {
        let c = self.peek().ok_or(())?;
        self.at += 1;
        let simple = match c {
            'f' => Some('\u{c}'),
            'n' => Some('\n'),
            'r' => Some('\r'),
            't' => Some('\t'),
            'v' => Some('\u{b}'),
            '0' if !self.peek().is_some_and(|d| d.is_ascii_digit()) => Some('\0'),
            _ if SYNTAX.contains(c) => Some(c),
            _ => None,
        };
        if let Some(ch) = simple {
            return Ok(Some(ch));
        }
        match c {
            'c' => {
                let letter = self.peek().filter(char::is_ascii_alphabetic).ok_or(())?;
                self.at += 1;
                Ok(char::from_u32(letter as u32 % 32))
            }
            'x' => {
                let value = self.hex(2).ok_or(())?;
                Ok(char::from_u32(value))
            }
            'u' => self.unicode_escape(),
            _ => Err(()),
        }
    }

    fn hex(&mut self, count: usize) -> Option<u32> {
        let digits: String = self.chars.get(self.at..self.at + count)?.iter().collect();
        if !digits.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        self.at += count;
        u32::from_str_radix(&digits, 16).ok()
    }

    fn unicode_escape(&mut self) -> Result<Option<char>, ()> {
        if self.eat("{") {
            let start = self.at;
            while self.peek().is_some_and(|c| c.is_ascii_hexdigit()) {
                self.at += 1;
            }
            let digits: String = self.chars[start..self.at].iter().collect();
            if digits.is_empty() || !self.eat("}") {
                return Err(());
            }
            let value = u32::from_str_radix(&digits, 16).map_err(|_| ())?;
            if value > 0x10FFFF {
                return Err(());
            }
            return Ok(char::from_u32(value));
        }
        let high = self.hex(4).ok_or(())?;
        if (0xD800..0xDC00).contains(&high) && self.chars[self.at..].starts_with(&['\\', 'u']) {
            let back = self.at;
            self.at += 2;
            match self.hex(4) {
                Some(low) if (0xDC00..0xE000).contains(&low) => {
                    return Ok(char::from_u32(
                        0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00),
                    ));
                }
                _ => self.at = back,
            }
        }
        Ok(char::from_u32(high))
    }

    fn class(&mut self) -> Step {
        self.at += 1;
        let negated = self.eat("^");
        let mut items = String::new();
        loop {
            match self.peek() {
                None => return Err(()),
                Some(']') => {
                    self.at += 1;
                    break;
                }
                _ => {}
            }
            let first = self.class_atom()?;
            let ranged = self.peek() == Some('-') && self.peek_at(1).is_some_and(|c| c != ']');
            if ranged {
                self.at += 1;
                let last = self.class_atom()?;
                let (ClassAtom::Char(from), ClassAtom::Char(to)) = (first, last) else {
                    return Err(());
                };
                if from > to {
                    return Err(());
                }
                items.push_str(&format!("{}-{}", literal(from), literal(to)));
            } else {
                match first {
                    ClassAtom::Char(c) => items.push_str(&literal(c)),
                    ClassAtom::Set(set) => items.push_str(&set),
                }
            }
        }
        if items.is_empty() {
            self.out.push_str(if negated { ANY } else { NOTHING });
        } else {
            self.out
                .push_str(&format!("[{}{items}]", if negated { "^" } else { "" }));
        }
        Ok(())
    }

    fn class_atom(&mut self) -> Result<ClassAtom, ()> {
        let c = self.peek().ok_or(())?;
        self.at += 1;
        if c != '\\' {
            return Ok(ClassAtom::Char(c));
        }
        let next = self.peek().ok_or(())?;
        if let Some(set) = class_escape(next) {
            self.at += 1;
            return Ok(ClassAtom::Set(set));
        }
        match next {
            'b' => {
                self.at += 1;
                Ok(ClassAtom::Char('\u{8}'))
            }
            '-' => {
                self.at += 1;
                Ok(ClassAtom::Char('-'))
            }
            'p' | 'P' => {
                let before = self.out.len();
                self.property(next)?;
                let set = self.out.split_off(before);
                Ok(ClassAtom::Set(set))
            }
            _ => match self.character_escape()? {
                Some(ch) => Ok(ClassAtom::Char(ch)),
                None => Ok(ClassAtom::Set(NOTHING.to_string())),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{compile, test};

    fn matches(pattern: &str, text: &str) -> bool {
        test(&compile(pattern).expect("compiles"), text)
    }

    #[test]
    fn what_javascript_refuses_gives_no_pattern() {
        for refused in [
            "(?i)abc",
            "a{",
            r"\#",
            "[[:alpha:]]",
            "(?m:a)",
            "[a&&b]",
            r"\1(a)\2",
            "a)",
            "*a",
            "[z-a]",
            r"[\d-z]",
            "^*",
            r"\k<x>",
            "(?<a>x)(?<a>y)",
        ] {
            assert!(compile(refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn lines_end_where_javascript_ends_them() {
        assert!(matches("^b", "a\rb"));
        assert!(matches("^b", "a\u{2028}b"));
        assert!(matches("a$", "a\r\n"));
        assert!(!matches("a.b", "a\rb"));
        assert!(matches("(?s:a.b)", "a\rb"));
    }

    #[test]
    fn classes_are_javascripts() {
        assert!(matches(r"^\s$", "\u{feff}"));
        assert!(!matches(r"^\s$", "\u{85}"));
        assert!(!matches(r"\w", "é"));
        assert!(!matches(r"\bé", " é"));
        assert!(matches(r"(?i:\w)", "\u{17f}"));
        assert!(matches(r"[^\s]", "x"));
        assert!(matches(r"[\s\S]", "\n"));
    }

    #[test]
    fn rubys_anchors_are_the_texts() {
        assert!(matches(r"\Afoo", "foo\nbar"));
        assert!(!matches(r"\Abar", "foo\nbar"));
        assert!(matches(r"bar\z", "foo\nbar"));
        assert!(matches(r"bar\Z", "foo\nbar\n"));
        assert!(matches(r"[\h]+x", "a9x"));
    }

    #[test]
    fn escapes_and_quantifiers() {
        assert!(matches(r"\/\x41\u0042\u{43}", "/ABC"));
        assert!(matches(r"a{2,3}?b", "aab"));
        assert!(matches(r"(a)\1", "aa"));
        assert!(matches(r"(?<n>a)\k<n>", "aa"));
        assert!(matches(r"[^]", "x"));
        assert!(!matches(r"[]", "x"));
        assert!(matches(r"\ud83d\ude00", "\u{1F600}"));
    }
}
