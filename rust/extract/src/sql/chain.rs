//! Chains of SQL operands. The parser reads `a AND b AND ...`, `1 + 1 + ...` and `SELECT ... UNION
//! SELECT ...` in a loop, past its own limit on nesting, into a tree one level deeper per operator,
//! which it then walks and drops by recursion. So the depth of that tree is measured on the text,
//! before the parser reads it. The same walk settles what the parser's tokenizer cannot: the data of
//! more than one `COPY ... FROM STDIN` written on one line, and psql's `\copy`, which is no SQL.
use std::borrow::Cow;

use crate::depth::MAX_DEPTH;

/// Written over the first operator past the limit: a control character, part of no dialect's names
/// or operators, so that statement alone is one the parser cannot read.
const UNREADABLE: u8 = 1;
/// The words after `BEGIN` and `END` that tell the splitter whether these open and close a block.
const AFTER_BLOCKS: [&str; 9] = [
    "IF",
    "WHILE",
    "LOOP",
    "REPEAT",
    "FOR",
    "TRAN",
    "TRANSACTION",
    "WORK",
    "DISTRIBUTED",
];
/// psql's command that copies a table's rows, as it is written.
const COPY_COMMAND: &str = "\\copy";
/// How many strings may hold one another, each read as SQL of its own.
const MAX_STRINGS: usize = 8;

/// The operators written as words that take what stands before them as their left operand.
const WORD_OPERATORS: [&str; 17] = [
    "IS", "LIKE", "ILIKE", "RLIKE", "REGEXP", "SIMILAR", "IN", "BETWEEN", "COLLATE", "AT", "DIV",
    "MOD", "XOR", "ISNULL", "NOTNULL", "OVERLAPS", "ESCAPE",
];
const SET_OPERATORS: [&str; 4] = ["UNION", "EXCEPT", "INTERSECT", "MINUS"];
/// The words after which another expression starts, side by side with the one before.
const CLAUSES: [&str; 18] = [
    "SELECT",
    "FROM",
    "WHERE",
    "ON",
    "HAVING",
    "GROUP",
    "ORDER",
    "BY",
    "LIMIT",
    "WHEN",
    "THEN",
    "ELSE",
    "SET",
    "VALUES",
    "JOIN",
    "USING",
    "RETURNING",
    "QUALIFY",
];
/// The words that start a statement, which SQL Server's scripts write with no `;` before.
const STATEMENTS: [&str; 5] = ["INSERT", "UPDATE", "DELETE", "CREATE", "ALTER"];

/// The heights of the trees read so far between one pair of parentheses, or of `CASE` and `END`:
/// an operator's left operand is all that binds tighter before it.
#[derive(Default)]
struct Level {
    case: bool,
    /// The operand being read, with the operators that bind tighter than `AND`.
    operand: usize,
    and: usize,
    or: usize,
    /// The highest expression before the last comma or clause word, and the chain of set operators.
    beside: usize,
    set: usize,
}

impl Level {
    fn operator(&mut self) -> usize {
        self.operand += 1;
        self.operand
    }

    fn and(&mut self) -> usize {
        self.and = self.and.max(self.operand) + 1;
        self.operand = 0;
        self.and
    }

    fn or(&mut self) -> usize {
        self.or = self.or.max(self.and).max(self.operand) + 1;
        (self.operand, self.and) = (0, 0);
        self.or
    }

    fn next_expression(&mut self) {
        self.beside = self.beside.max(self.or).max(self.and).max(self.operand);
        (self.operand, self.and, self.or) = (0, 0, 0);
    }

    fn set_operator(&mut self) -> usize {
        self.next_expression();
        self.set = self.set.max(self.beside) + 1;
        self.beside = 0;
        self.set
    }

    fn height(mut self) -> usize {
        self.next_expression();
        self.set.max(self.beside)
    }
}

/// The levels open at one place of the text, the statement's own first.
struct Levels(Vec<Level>);

impl Levels {
    fn new() -> Self {
        Self(vec![Level::default()])
    }

    fn innermost(&mut self) -> &mut Level {
        self.0.last_mut().expect("the statement's own level")
    }

    /// Closes the innermost level, one operand of the level around it.
    fn close(&mut self) {
        if self.0.len() == 1 {
            return;
        }
        let height = self.0.pop().map_or(0, Level::height) + 1;
        let around = self.innermost();
        around.operand = around.operand.max(height);
    }
}

/// What the general dialect's tokenizer, which the splitter reads a text with, makes of one place.
enum Token {
    /// A comment, or whitespace on one line.
    Blank,
    Newline,
    /// A string or a quoted name, its text from and to these bytes, and the escape of a quote in it.
    Quoted(usize, usize, Escape),
    /// A string between two `$tag$`, its text from and to these bytes.
    Dollar(usize, usize),
    Word,
    Operator,
    /// Any other byte or character.
    Mark,
}

#[derive(Clone, Copy, PartialEq)]
enum Escape {
    None,
    Doubled,
    /// Doubled, or after a backslash: only in `E'...'` and `X'...'`, whatever the text's own dialect.
    Backslash,
}

const OPERATORS: &[u8] = b"*/%|&^<>=!~:";

fn is_word_char(c: char) -> bool {
    c.is_alphabetic() || c.is_ascii_digit() || matches!(c, '_' | '$' | '#' | '@')
}

fn word_end(text: &str, from: usize) -> usize {
    text[from..]
        .find(|c| !is_word_char(c))
        .map_or(text.len(), |n| from + n)
}

/// Where the quoted text that opens at `from` closes.
fn closing_quote(bytes: &[u8], from: usize, escape: Escape) -> usize {
    let quote = bytes[from];
    let mut i = from + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' && escape == Escape::Backslash {
            i += 1;
        } else if bytes[i] == quote {
            if bytes.get(i + 1) != Some(&quote) {
                return i;
            }
            i += 1;
        }
        i += 1;
    }
    bytes.len()
}

/// Where the comment that opens at `from` ends, one inside it closed first.
fn comment_end(bytes: &[u8], from: usize) -> usize {
    let mut open = 1;
    let mut i = from + 2;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"/*") {
            open += 1;
            i += 2;
        } else if bytes[i..].starts_with(b"*/") {
            open -= 1;
            i += 2;
            if open == 0 {
                return i;
            }
        } else {
            i += 1;
        }
    }
    bytes.len()
}

/// The `$tag$ ... $tag$` that opens at `at`, and where it ends; `None` when it is none or not closed.
fn dollar_quoted(text: &str, at: usize) -> Option<(Token, usize)> {
    let tag = text[at + 1..].find(|c: char| !c.is_alphanumeric() && c != '_')?;
    let from = at + tag + 2;
    if !text[at + 1 + tag..].starts_with('$') {
        return None;
    }
    let to = from + text[from..].find(&text[at..from])?;
    Some((Token::Dollar(from, to), to + from - at))
}

/// Oracle's `q'[ ... ]'`, whose quote opens at `quote`, and where it ends.
fn delimited(text: &str, quote: usize) -> Option<(Token, usize)> {
    let open = text[quote + 1..].chars().next()?;
    let close = match open {
        c if c.is_whitespace() => return None,
        '[' => ']',
        '{' => '}',
        '<' => '>',
        '(' => ')',
        c => c,
    };
    let from = quote + 1 + open.len_utf8();
    let to = from + text[from..].find(&format!("{close}'"))?;
    let end = to + close.len_utf8() + 1;
    Some((Token::Quoted(from, to, Escape::None), end))
}

/// The token at `at`, and where it ends.
fn token(text: &str, at: usize) -> (Token, usize) {
    let bytes = text.as_bytes();
    let next = bytes.get(at + 1).copied();
    let quoted = |from: usize, escape| {
        let to = closing_quote(bytes, from, escape).min(bytes.len());
        (
            Token::Quoted(from + 1, to, escape),
            (to + 1).min(bytes.len()),
        )
    };
    match bytes[at] {
        b'\n' => (Token::Newline, at + 1),
        b'\r' => (Token::Newline, at + 1 + usize::from(next == Some(b'\n'))),
        b'-' if next == Some(b'-') => {
            let end = text[at..].find('\n').map_or(text.len(), |n| at + n);
            (Token::Blank, end)
        }
        b'/' if next == Some(b'*') => (Token::Blank, comment_end(bytes, at)),
        b'\'' | b'"' | b'`' => quoted(at, Escape::Doubled),
        b'$' => dollar_quoted(text, at).unwrap_or((Token::Mark, at + 1)),
        b if b == b'+' || b == b'-' || OPERATORS.contains(&b) => {
            let mut end = at + 1;
            // A `/*` opens a comment there, but after the `/` of `//` or the `|` of `||/`.
            while bytes.get(end).is_some_and(|b| OPERATORS.contains(b))
                && (!bytes[end..].starts_with(b"/*") || b"/|".contains(&bytes[end - 1]))
            {
                end += 1;
            }
            (Token::Operator, end)
        }
        // A word starts right after a number's digits.
        b if b.is_ascii_digit() => {
            let digits = bytes[at..].iter().take_while(|b| b.is_ascii_digit());
            (Token::Mark, at + digits.count())
        }
        b'#' if matches!(next, Some(b'-' | b'>')) => (Token::Mark, at + 1),
        _ => {
            let c = text[at..].chars().next().unwrap_or_default();
            if c.is_whitespace() {
                return (Token::Blank, at + c.len_utf8());
            }
            if !is_word_char(c) {
                return (Token::Mark, at + c.len_utf8());
            }
            let end = word_end(text, at);
            // After a `.` the word is a name, not the prefix of a string.
            if bytes.get(end) == Some(&b'\'') && (at == 0 || bytes[at - 1] != b'.') {
                match &bytes[at..end] {
                    b"e" | b"E" | b"x" | b"X" => return quoted(end, Escape::Backslash),
                    [b'q' | b'Q'] | [b'n' | b'N', b'q' | b'Q'] => {
                        if let Some(found) = delimited(text, end) {
                            return found;
                        }
                    }
                    _ => {}
                }
            }
            (Token::Word, end)
        }
    }
}

/// Where the token at `at` ends.
fn token_end(text: &str, at: usize) -> usize {
    token(text, at).1
}

/// Whether nothing but whitespace and comments stands between `at` and the end of its line.
fn ends_line(text: &str, mut at: usize) -> bool {
    while at < text.len() {
        match token(text, at) {
            (Token::Newline, _) => return true,
            (Token::Blank, end) if text[at..end].contains('\n') => return true,
            (Token::Blank, end) => at = end,
            _ => return false,
        }
    }
    true
}

/// Where the data of a `COPY ... FROM STDIN` that starts at `from` ends, and where its terminator
/// does: a line that is `\.` alone, or the end of the text when there is none.
fn copy_data(text: &str, from: usize) -> (usize, usize) {
    let mut line = from;
    loop {
        let end = text[line..]
            .find(['\n', '\r'])
            .map_or(text.len(), |n| line + n);
        if &text[line..end] == "\\." {
            return (line, end);
        }
        if end == text.len() {
            return (end, end);
        }
        line = token(text, end).1;
    }
}

/// Whether the statement being read is a `COPY ... FROM STDIN`, whose data the splitter takes from
/// the line after its `;`, by the tokenizer's own rule.
#[derive(Default)]
struct Copy {
    /// Whether the statement has a token yet, and whether its first is `COPY`.
    started: bool,
    copies: bool,
    after_from: bool,
    from_stdin: bool,
    parentheses: usize,
}

impl Copy {
    fn note(&mut self, word: &str) {
        let is = |name: &str| word.eq_ignore_ascii_case(name);
        self.copies |= !self.started && is("COPY");
        self.started = true;
        self.from_stdin |= self.after_from && self.parentheses == 0 && is("STDIN");
        self.after_from = is("FROM");
        match word {
            "(" => self.parentheses += 1,
            ")" => self.parentheses = self.parentheses.saturating_sub(1),
            _ => {}
        }
    }
}

/// The statement being read.
struct Reading {
    levels: Levels,
    /// Whether it has a token yet, and whether it is a command of psql, as `\copy ... from stdin`
    /// with its data: no dialect reads one, so it is not measured.
    started: bool,
    command: bool,
    /// Whether its rest is being blanked.
    blanking: bool,
    /// How many of the next tokens the splitter may look at because of the word before them.
    looked_at: usize,
    /// Whether an `IS` or `AS` was kept since its rest is blanked.
    declared: bool,
    /// The heights of its `$tag$` strings so far, which SQLite reads as SQL between two parameters.
    dollars: usize,
}

impl Reading {
    fn new() -> Self {
        Self {
            levels: Levels::new(),
            started: false,
            command: false,
            blanking: false,
            looked_at: 0,
            declared: false,
            dollars: 0,
        }
    }

    /// The new height of the operand the word is an operator of, 0 when it is none.
    fn word(&mut self, word: &str) -> usize {
        let is = |words: &[&str]| words.iter().any(|w| w.eq_ignore_ascii_case(word));
        let level = self.levels.innermost();
        if is(&["AND"]) {
            return level.and();
        } else if is(&["OR"]) {
            return level.or();
        } else if is(&WORD_OPERATORS) {
            return level.operator();
        } else if is(&SET_OPERATORS) {
            return level.set_operator();
        } else if is(&CLAUSES) {
            level.next_expression();
        } else if is(&["CASE"]) {
            self.levels.0.push(Level {
                case: true,
                ..Level::default()
            });
        } else if is(&["END"]) && level.case {
            self.levels.close();
        } else if is(&STATEMENTS) && self.levels.0.len() == 1 {
            self.levels = Levels::new();
            self.blanking = false;
        }
        0
    }

    /// Whether the splitter may look at `word`, so that it stays when the rest is blanked.
    fn keeps(&mut self, word: &str, copy: &Copy) -> bool {
        let is = |words: &[&str]| words.iter().any(|w| w.eq_ignore_ascii_case(word));
        let near = self.looked_at > 0;
        self.looked_at = self.looked_at.saturating_sub(1);
        if is(&["BEGIN", "END"]) || (copy.copies && is(&["FROM"])) {
            self.looked_at = 1;
        } else if near && is(&AFTER_BLOCKS) {
            self.looked_at = 2;
        } else if is(&["IS", "AS"]) && self.levels.0.len() == 1 && !self.declared {
            self.declared = true;
            self.looked_at = 2;
        } else {
            // A GO kept without the rest of its line would separate statements.
            return is(&["CASE"]) || (near && !is(&["GO"])) || (copy.copies && is(&["STDIN"]));
        }
        true
    }
}

/// Whether the psql command that starts at `at` is a `\copy`; psql reads its commands' names in lower
/// case alone.
fn is_copy_command(text: &str, at: usize) -> bool {
    text[at..]
        .strip_prefix(COPY_COMMAND)
        .is_some_and(|rest| !rest.starts_with(is_word_char))
}

/// Where the line of `text` that `at` is on ends, before its line break.
fn line_end(text: &str, at: usize) -> usize {
    text[at..].find(['\n', '\r']).map_or(text.len(), |n| at + n)
}

/// Whether the `\copy` that is `command` reads its rows from the lines after it.
fn copies_from_stdin(command: &str) -> bool {
    let mut copy = Copy::default();
    let mut at = 1;
    while at < command.len() {
        let (token, end) = token(command, at);
        if !matches!(token, Token::Newline | Token::Blank) {
            copy.note(&command[at..end]);
        }
        at = end;
    }
    copy.copies && copy.from_stdin
}

/// Writes whitespace over `from..to` of `text` in `out`, its line ends kept, each character as one of
/// the same length in UTF-8 and in UTF-16, so that every offset is kept.
fn erase(out: &mut Option<Vec<u8>>, text: &str, from: usize, to: usize) {
    let out = out.get_or_insert_with(|| text.as_bytes().to_vec());
    let mut at = from;
    for c in text[from..to].chars() {
        let space = match c.len_utf8() {
            1 => " ",
            2 => "\u{A0}",
            3 => "\u{2003}",
            _ => "\u{A0}\u{A0}",
        };
        let end = at + c.len_utf8();
        if !matches!(c, '\n' | '\r') {
            out[at..end].copy_from_slice(space.as_bytes());
        }
        at = end;
    }
}

/// Blanks `from..to` of `text` in `out`; only a byte that is a character of its own is written over.
fn blank(out: &mut Option<Vec<u8>>, text: &str, from: usize, to: usize) {
    let out = out.get_or_insert_with(|| text.as_bytes().to_vec());
    for b in out[from..to].iter_mut().filter(|b| b.is_ascii_graphic()) {
        *b = b' ';
    }
}

/// `text` as the parser may read it: a statement whose operands make a tree deeper than `MAX_DEPTH`
/// is made unreadable from there and its rest blanked, as the parser takes time in the square of the
/// tokens on a line. A function's body given as a string that holds such a statement is blanked
/// alone. A `\copy` ends at its line's end, as psql reads it: it is left as a statement no dialect
/// reads, and its data as none. Of the data of several COPYs on one line, all but the last `\.` is
/// blanked, as the tokenizer takes the lines up to the first one for the data of the first COPY alone.
/// Nothing else changes, and every offset is kept.
pub fn bounded(text: &str) -> Cow<'_, str> {
    if text.len() <= MAX_DEPTH && !text.contains(COPY_COMMAND) && !may_copy_twice(text) {
        return Cow::Borrowed(text);
    }
    match scan(text, 0) {
        (_, None) => Cow::Borrowed(text),
        (_, Some(out)) => Cow::Owned(String::from_utf8(out).unwrap_or_default()),
    }
}

/// Whether a short text may hold two `COPY ... FROM STDIN`: it names STDIN more than once.
fn may_copy_twice(text: &str) -> bool {
    text.to_ascii_uppercase().matches("STDIN").count() > 1
}

/// The height of the highest tree in the string whose text is `text`, `strings` strings deep.
fn height_in_string(text: &str, escape: Escape, strings: usize) -> usize {
    if strings > MAX_STRINGS {
        return MAX_DEPTH + 1;
    }
    match escape {
        Escape::None => scan(text, strings).0,
        Escape::Doubled => scan(&text.replace("''", "'"), strings).0,
        Escape::Backslash => scan(&text.replace("''", "'").replace("\\'", "'"), strings).0,
    }
}

/// The height of the highest tree in `text`, and `text` as `bounded` gives it when that differs. In
/// a string, `strings` of them deep, it stops at the first tree too high.
fn scan(text: &str, strings: usize) -> (usize, Option<Vec<u8>>) {
    let bytes = text.as_bytes();
    let mut out: Option<Vec<u8>> = None;
    let mut highest = 0;
    let mut reading = Reading::new();
    let mut copy = Copy::default();
    // How many COPYs of this line have their data on the lines after it.
    let mut data_next = 0;
    // Whether a line ended since the last token.
    let mut new_line = true;
    // Whether the last token stands before a function's body, which may be a string.
    let mut before_body = false;
    let mut i = 0;
    while i < bytes.len() {
        let at = i;
        let (token, end) = token(text, at);
        i = end;
        let written = &text[at..end];
        if matches!(token, Token::Newline | Token::Blank) {
            new_line |= written.contains('\n');
            if reading.blanking {
                blank(&mut out, text, at, end);
            }
            if data_next > 0 && matches!(token, Token::Newline) {
                let (mut data, mut after) = copy_data(text, i);
                for _ in 1..data_next {
                    if after == text.len() {
                        break;
                    }
                    (data, after) = copy_data(text, token_end(text, after));
                    erase(&mut out, text, i, data);
                }
                data_next = 0;
                // A statement that starts before the data and goes on after it holds the data as SQL.
                if copy.started {
                    blank(&mut out, text, i, data);
                }
                i = after;
            }
            continue;
        }
        if written == "\\" && !reading.started && is_copy_command(text, at) {
            let command = line_end(text, at);
            i = command;
            if copies_from_stdin(&text[at..command]) && command < text.len() {
                i = copy_data(text, token_end(text, command)).1;
            }
            erase(&mut out, text, end, i);
            // The `;` ends the command, which is one statement not read.
            if let Some(out) = &mut out {
                out[end] = b';';
            }
            reading = Reading::new();
            copy = Copy::default();
            new_line = false;
            before_body = false;
            continue;
        }
        let separates = (written == "/" || written.eq_ignore_ascii_case("GO"))
            && new_line
            && ends_line(text, end);
        new_line = false;
        let was_before_body = before_body;
        before_body = matches!(token, Token::Word)
            && ["AS", "RETURN"]
                .iter()
                .any(|w| w.eq_ignore_ascii_case(written));
        if written == ";" {
            data_next += usize::from(copy.copies && copy.from_stdin);
            copy = Copy::default();
        } else {
            copy.note(written);
        }
        if written == ";" || separates {
            reading = Reading::new();
            continue;
        }
        if !reading.started {
            reading.started = true;
            reading.command = written == "\\";
        }
        let mut height = 0;
        match token {
            Token::Word => height = reading.word(written),
            Token::Operator => height = reading.levels.innermost().operator(),
            Token::Quoted(from, to, escape) if was_before_body && to - from > MAX_DEPTH => {
                if height_in_string(&text[from..to], escape, strings + 1) > MAX_DEPTH {
                    blank(&mut out, text, from, to);
                }
            }
            Token::Dollar(from, to) => {
                reading.dollars += height_in_string(&text[from..to], Escape::None, strings + 1);
                if reading.dollars > MAX_DEPTH {
                    blank(&mut out, text, from, to);
                }
            }
            _ if written == "(" => reading.levels.0.push(Level::default()),
            _ if written == ")" => {
                while reading.levels.innermost().case {
                    reading.levels.close();
                }
                reading.levels.close();
            }
            _ if written == "," => reading.levels.innermost().next_expression(),
            _ => {}
        }
        if reading.command {
            continue;
        }
        highest = highest.max(height);
        if strings > 0 && highest > MAX_DEPTH {
            return (highest, out);
        }
        if reading.blanking {
            if matches!(token, Token::Word) && reading.keeps(written, &copy)
                || matches!(written, "(" | ")")
            {
                continue;
            }
            blank(&mut out, text, at, end);
            if !matches!(token, Token::Word) && reading.looked_at > 0 {
                // A token of no meaning, so that what follows does not come next to the kept word.
                reading.looked_at -= 1;
                mark(&mut out, text, at);
            }
        } else if height > MAX_DEPTH {
            mark(&mut out, text, at);
            reading.blanking = true;
        }
    }
    (highest, out)
}

/// Writes `UNREADABLE` over the character at `at`, when that is one byte.
fn mark(out: &mut Option<Vec<u8>>, text: &str, at: usize) {
    if text.as_bytes()[at].is_ascii() {
        out.get_or_insert_with(|| text.as_bytes().to_vec())[at] = UNREADABLE;
    }
}

#[cfg(test)]
mod tests {
    use super::bounded;
    use crate::depth::{MAX_DEPTH, on_deep_stack};
    use crate::extract_file;
    use crate::sql::{SQL_HOLE, Statement};

    fn is_kept(text: &str) -> bool {
        bounded(text) == text
    }

    #[test]
    fn a_chain_is_kept_up_to_the_limit_whatever_its_operator() {
        for operator in [
            " + 1",
            " AND a",
            " or a",
            " UNION SELECT 1",
            "::int",
            " || (b)",
        ] {
            let chain = |n: usize| format!("SELECT 1{} FROM t", operator.repeat(n));
            assert!(is_kept(&chain(MAX_DEPTH - 1)), "{operator}");
            assert!(!is_kept(&chain(MAX_DEPTH + 1)), "{operator}");
        }
    }

    #[test]
    fn a_chain_in_parentheses_a_case_or_a_body_given_as_a_string_counts() {
        let half = " + 1".repeat(MAX_DEPTH / 2 + 1);
        assert!(!is_kept(&format!("SELECT (1{half}){half}")));
        assert!(!is_kept(&format!(
            "SELECT CASE WHEN 1{half} THEN 2 END{half}"
        )));
        let cases = " + CASE WHEN a = 1 THEN 1 END".repeat(MAX_DEPTH + 1);
        assert!(!is_kept(&format!("SELECT 1{cases}")));
        let body = " + 1".repeat(MAX_DEPTH + 1);
        assert!(!is_kept(&format!(
            "CREATE FUNCTION f() AS 'SELECT 1{body}'"
        )));
        assert!(!is_kept(&format!(
            "CREATE FUNCTION f() AS $$ SELECT 1{body} $$"
        )));
    }

    #[test]
    fn what_stands_side_by_side_is_no_chain() {
        let n = MAX_DEPTH * 3;
        for text in [
            format!("INSERT INTO t VALUES {}(1)", "(1 + 1, 'a+b'),".repeat(n)),
            format!("INSERT INTO t VALUES ('{}')", "a+b/".repeat(n)),
            "SELECT a\nFROM t\n/\n".repeat(n),
            format!("SELECT CASE {} END", "WHEN a = 1 THEN 2 + 3 ".repeat(n)),
            "SELECT a - 1 FROM t;\n".repeat(n),
            "SELECT 1 UNION SELECT 2\nGO\n".repeat(n),
            format!(
                "SELECT 1 -- {}\n/* {} */",
                "+ 1 ".repeat(n),
                "+ 1 ".repeat(n)
            ),
            format!(
                "SELECT 1 FROM t WHERE a = 1{}",
                " OR a = 1 AND b = 2".repeat(MAX_DEPTH - 3)
            ),
        ] {
            assert!(is_kept(&text), "{}", &text[..60]);
        }
    }

    /// The tables an .sql file's edges name, and how many statements were not read.
    fn tables(text: String) -> (Vec<String>, u32) {
        let read = on_deep_stack(move || extract_file("sql", "a.sql", &text));
        let file = read.expect("a thread").expect("an extraction");
        let names = file.edges.into_iter().map(|e| e.dst_name).collect();
        (names, file.statements_not_read)
    }

    #[test]
    fn only_the_statement_with_the_chain_is_left_out() {
        for chain in [
            "\n+ 1",
            "+1",
            "\nAND a",
            "\nOR a",
            "\nUNION SELECT 1",
            "\n+ CASE WHEN (a = 1) THEN 'x;' END",
            "\n|| 'é' -- é;",
        ] {
            let text = |n: usize| {
                let long = chain.repeat(n);
                format!("SELECT * FROM a;\nSELECT 1 FROM b WHERE a{long}\n;\nSELECT * FROM c;\n")
            };
            // An operand adds the levels of its own.
            assert_eq!(tables(text(MAX_DEPTH - 5)).0, ["a", "b", "c"], "{chain}");
            let (names, not_read) = tables(text(9 * MAX_DEPTH));
            assert_eq!(
                (names, not_read),
                (vec!["a".into(), "c".into()], 1),
                "{chain}"
            );
        }
    }

    #[test]
    fn the_rest_of_a_statement_past_the_limit_is_blanked_and_its_blocks_and_offsets_are_kept() {
        let ends = "THEN 'a;b' é END); SELECT 1 + 1";
        let text = format!("SELECT (CASE WHEN 1{} {ends}", "+1".repeat(MAX_DEPTH + 1));
        let read = bounded(&text);
        assert_eq!(read.len(), text.len());
        assert!(
            read.ends_with(&format!(
                "+1+1\u{1}  {}é END); SELECT 1 + 1",
                " ".repeat("THEN 'a;b' ".len())
            )),
            "{}",
            &read[read.len() - 60..]
        );
    }

    /// What the parser says of each statement of `text`, as it stands or `bounded`.
    fn statements(text: &str) -> Vec<Statement> {
        let text = text.to_string();
        let json = on_deep_stack(move || sql_tables::analyze(&text, SQL_HOLE, None));
        serde_json::from_str(&json.expect("a thread")).expect("the parser's JSON")
    }

    /// All that an extraction takes from a statement.
    fn said(statement: &Statement) -> String {
        format!("{statement:?}")
    }

    fn rows(n: usize) -> String {
        let row = |i: usize| format!("{i}\t2020-01-{:02} 10:00:00\t-{i}\tit's\n", i % 28 + 1);
        (0..n).map(row).collect()
    }

    #[test]
    fn the_data_of_a_copy_is_no_statement() {
        let after = "CREATE TABLE last (a int);\nCREATE VIEW v AS SELECT * FROM last;\n";
        for head in [
            "COPY t FROM stdin;",
            "copy s.t (a, \"b\") from STDIN with (format csv, null '-');",
            "-- Data\nCOPY t (a) FROM stdin /* x; */ ;  -- it's data",
        ] {
            for line in ["\n", "\r\n"] {
                let text = format!("{head}\n{}\\.\n\n{after}", rows(1500)).replace('\n', line);
                assert!(is_kept(&text), "{head}");
                let names = tables(text).0;
                assert!(
                    names.ends_with(&["last", "last", "v"].map(String::from)),
                    "{names:?}"
                );
            }
        }
        assert!(is_kept(&format!("COPY t FROM stdin;\n{}", rows(1500))));
        assert!(is_kept(&format!(
            "COPY t FROM stdin; SELECT 1;\n{}\\.\n{after}",
            rows(1500)
        )));
        let command = format!("\\copy t from stdin\n{}\\.\n{after}", rows(1500));
        assert_eq!(tables(command), (names(&["last", "last", "v"]), 1));
    }

    fn names(all: &[&str]) -> Vec<String> {
        all.iter().map(|n| (*n).to_string()).collect()
    }

    #[test]
    fn the_statements_on_the_line_of_a_copy_and_after_its_data_are_read() {
        // Rows whose text is SQL, an open quote or longer in UTF-8 than in UTF-16.
        for data in ["1\tx\n", "", "it's\n", "DROP TABLE no;\n", "é😀\u{2003}'\n"] {
            for line in ["\n", "\r\n"] {
                let read = |text: &str| tables(text.replace('\n', line));
                assert_eq!(
                    read(&format!(
                        "COPY t FROM stdin; SELECT 1 FROM a;\n{data}\\.\nSELECT 1 FROM b;\n"
                    )),
                    (names(&["t", "a", "b"]), 0),
                    "{data}"
                );
                // The statement on the COPY's line ends after the data.
                assert_eq!(
                    read(&format!(
                        "COPY t FROM stdin; SELECT 1\n{data}\\.\nFROM a; SELECT 1 FROM b;"
                    )),
                    (names(&["t", "a", "b"]), 0),
                    "{data}"
                );
                assert_eq!(
                    read(&format!(
                        "COPY t FROM stdin; COPY u FROM stdin; SELECT 1 FROM a;\n{data}\\.\n{data}\\.\nSELECT 1 FROM b;"
                    )),
                    (names(&["t", "u", "a", "b"]), 0),
                    "{data}"
                );
                // The rows never end, so all that follows is data.
                assert_eq!(
                    read(&format!("COPY t FROM stdin; SELECT 1 FROM a;\n{data}")),
                    (names(&["t", "a"]), 0),
                    "{data}"
                );
            }
        }
    }

    #[test]
    fn a_copy_command_of_psql_ends_at_its_line_s_end() {
        for data in ["1\tx\n", "", "it's\n", "DROP TABLE no;\n", "é😀\u{2003}'\n"] {
            for command in [
                "\\copy t from stdin",
                "  \\copy t (a, b) FROM STDIN with (format csv, quote '\"');",
                "SELECT 1 FROM a; \\copy t from stdin delimiter ''' ",
            ] {
                for line in ["\n", "\r\n"] {
                    let text = format!("{command}\n{data}\\.\nSELECT 1 FROM b;\n");
                    let (read, not_read) = tables(text.replace('\n', line));
                    assert_eq!(
                        (read.last(), not_read),
                        (Some(&"b".to_string()), 1),
                        "{text}"
                    );
                    assert!(!read.contains(&"no".to_string()), "{text}");
                }
            }
        }
        // One with no rows in the text, and one in a string or a comment, which is no command.
        for (text, not_read) in [
            ("\\copy t from 'a.csv' csv\nSELECT 1 FROM b;", 1),
            (
                "\\copy (select 1 from stdin) to 'it.csv'\nSELECT 1 FROM b;",
                1,
            ),
            ("\\copy t to stdout\nSELECT 1 FROM b;", 1),
            ("/*\n\\copy t from stdin\n*/ SELECT 1 FROM b;", 0),
        ] {
            assert_eq!(tables(text.into()), (names(&["b"]), not_read), "{text}");
        }
        let text = "SELECT '\n\\copy t from stdin\n' FROM b;";
        assert!(is_kept(text));
        assert_eq!(tables(text.into()), (names(&["b"]), 0));
    }

    #[test]
    fn each_statement_says_where_its_own_text_is() {
        let text =
            "COPY t FROM stdin; SELECT 'é😀';\né😀\n\\.\n\\copy u from stdin\n😀é\n\\.\nSELECT 2;";
        let units: Vec<u16> = text.encode_utf16().collect();
        let own: Vec<String> = statements(&bounded(text))
            .iter()
            .map(|s| String::from_utf16_lossy(&units[s.from..s.to]))
            .collect();
        assert_eq!(own, ["COPY t FROM stdin", "SELECT 'é😀'", "\\", "SELECT 2"]);
    }

    #[test]
    fn no_order_of_the_pieces_of_a_copy_stops_the_parser() {
        let pieces = [
            "COPY t FROM stdin",
            "COPY t FROM",
            " stdin",
            ";",
            "; ",
            "\n",
            "\r\n",
            "\\.",
            "\\.\n",
            "\\copy t from stdin",
            "\\copy",
            "\\",
            "SELECT 1",
            "é😀",
            "'",
            "\"",
            "$$",
            "/*",
            "*/",
            "--",
            "/",
            "GO",
            "/*!50110 ",
            "BEGIN",
            "END",
            "CREATE PROCEDURE p AS ",
            "(",
            ")",
            "1\tx",
        ]
        .map(String::from);
        let mut numbers = Numbers(13);
        for _ in 0..4000 {
            let text: String = (0..12).map(|_| numbers.one_of(&pieces)).collect();
            for read in [&*bounded(&text), &*text] {
                for s in sql_tables::analyze(read, SQL_HOLE, None).lines() {
                    assert!(s.starts_with('['), "{text}");
                }
            }
        }
    }

    #[test]
    fn a_long_chain_after_a_copy_or_on_its_line_is_still_measured() {
        let chain = format!("SELECT 1{}", "\n+ 1".repeat(MAX_DEPTH + 1));
        for text in [
            format!("COPY t FROM stdin;\n1\n\\.\n{chain};"),
            format!("COPY t TO stdout;\n{chain};"),
            format!("SELECT * FROM stdin;\n{chain};"),
            format!("COPY t FROM stdin; {};", chain.replace('\n', "")),
            format!("COPY t FROM stdin; SELECT 1\n{chain}\n\\.\n;"),
            format!("\\copy t from stdin\n;{chain};"),
        ] {
            assert!(!is_kept(&text), "{}", &text[..40]);
        }
    }

    /// Numbers that look random and are the same in each run.
    struct Numbers(u64);

    impl Numbers {
        fn below(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            usize::try_from(self.0 % n as u64).expect("a small number")
        }

        fn one_of<'a>(&mut self, all: &'a [String]) -> &'a str {
            &all[self.below(all.len())]
        }
    }

    /// Statements in which the end of one could be misread, none with a long chain of its own.
    fn odd_statements() -> Vec<String> {
        let dashes = "a - b : ".repeat(MAX_DEPTH);
        let mut all: Vec<String> = [
            "INSERT INTO a VALUES ('it\\'s;', 'b\\'; - c');",
            "INSERT INTO a VALUES ('c:\\');",
            "INSERT INTO a VALUES (E'it\\'s; \\\\', x'41', N'n''s;');",
            "INSERT INTO a VALUES (q'[it's; one]', nq'{a'b;}');",
            "SELECT t.e, 1e FROM b AS t WHERE c = 'x;\ny';",
            "/* one /* it's; */ two; */ SELECT * FROM c;",
            "SELECT count(*)/* it's; */ FROM c; -- it's; here",
            "SELECT 2 */* all's; */ 3 FROM c;",
            "SELECT \"it's;\", `b;'` FROM d;",
            "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT a FROM e; -- it's $$;",
            "CREATE FUNCTION f() RETURNS int AS $b$ x = \"it's\"; /* $$ $b$ LANGUAGE plpython3u;",
            "CREATE FUNCTION f() RETURNS int AS 'SELECT ''a;b'' FROM e; -- c' LANGUAGE sql;",
            "CREATE TRIGGER g AFTER INSERT ON h BEGIN UPDATE i SET a = CASE WHEN b THEN 1 END; DELETE FROM j; END;",
            "CREATE PROCEDURE p() BEGIN IF a THEN INSERT INTO k VALUES (1); END IF; END;",
            "UPDATE l SET a = $1, b = a$b WHERE c = :d;",
            "SELECT a\nFROM m\n/ -- it's\n",
            "SELECT a FROM n\nGO\n",
            "\\connect it",
            ";",
        ]
        .map(String::from)
        .into();
        all.push(format!("COPY o FROM stdin;\n{}\\.\n", rows(400)));
        all.push(format!("INSERT INTO q VALUES ('{dashes}', $${dashes}$$);"));
        all.push(format!("/* {dashes} */ SELECT * FROM r;"));
        all
    }

    /// Statements with too long a chain, and with words after it that the splitter looks at.
    fn long_statements() -> Vec<String> {
        let chain = "\n+ 1".repeat(MAX_DEPTH + 9);
        [
            "SELECT 1#, 'it''s;' /* ; ' */, $$;'$$ FROM long;",
            "SELECT (1#), E'\\';', q'[;']' FROM long;",
            "CREATE TRIGGER t AFTER INSERT ON h BEGIN UPDATE long SET a = 1# + CASE WHEN b THEN 1 END + CASE WHEN b THEN 2 END; DELETE FROM long; END;",
            "CREATE PROCEDURE p() BEGIN IF a = 1# THEN SELECT 1 END IF; DELETE FROM long; END;",
            "CREATE PROCEDURE p(a int DEFAULT 1#) IS v int; BEGIN DELETE FROM long; END;",
            "CREATE PROCEDURE p AS SELECT 1# BEGIN TRANSACTION;",
            "COPY long (a#) FROM stdin;\n1;\t2020-01-01\tit's\n\\.\n",
            "SELECT (1#\nGO\n",
            "SELECT 1# FROM long\n/\n",
        ]
        .map(|s| s.replace('#', &chain))
        .into()
    }

    #[test]
    fn a_text_with_no_long_chain_is_read_as_if_it_had_no_limit() {
        let (odd, mut numbers) = (odd_statements(), Numbers(7));
        for _ in 0..150 {
            let text: String = (0..12)
                .map(|_| numbers.one_of(&odd).to_string() + "\n")
                .collect();
            let (read, all) = (statements(&bounded(&text)), statements(&text));
            for (read, all) in read.iter().zip(&all) {
                assert_eq!(said(read), said(all), "{}", &text[all.from..all.to]);
            }
            assert_eq!(read.len(), all.len(), "{text}");
        }
    }

    #[test]
    fn each_statement_beside_one_with_a_long_chain_is_read_as_if_it_had_no_limit() {
        let (odd, long, mut numbers) = (odd_statements(), long_statements(), Numbers(11));
        let mut split = 0;
        for round in 0..90 {
            let before: String = (0..4)
                .map(|_| numbers.one_of(&odd).to_string() + "\n")
                .collect();
            let after: String = (0..4)
                .map(|_| numbers.one_of(&odd).to_string() + "\n")
                .collect();
            let text = format!("{before}{}\n{after}", long[round % long.len()]);
            let (read, all) = (statements(&bounded(&text)), statements(&text));
            // What is blanked may hold the quote that keeps the splitter from reading the text at all.
            if all.len() == 1 {
                continue;
            }
            split += 1;
            let mut left_out = 0;
            for (read, all) in read.iter().zip(&all) {
                if said(read) != said(all) {
                    left_out += 1;
                    let statement = &text[all.from..all.to];
                    assert_eq!((read.from, read.read), (all.from, false), "{statement}");
                }
            }
            assert_eq!(read.len(), all.len(), "{text}");
            assert!(left_out <= 1, "{left_out} left out of {text}");
        }
        assert!(split > 60, "{split}");
    }
}
