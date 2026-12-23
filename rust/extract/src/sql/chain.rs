//! Chains of SQL operands. The parser reads `a AND b AND ...`, `1 + 1 + ...` and `SELECT ... UNION
//! SELECT ...` in a loop, past its own limit on nesting, into a tree one level deeper per operator,
//! which it then walks and drops by recursion. So the depth of that tree is measured on the text,
//! before the parser reads it.
use std::borrow::Cow;

use crate::depth::MAX_DEPTH;

/// Written over the first operator past the limit: a control character, part of no dialect's names
/// or operators, so that statement alone is one the parser cannot read.
const UNREADABLE: u8 = 1;
/// The words the splitter finds the end of a statement by: they stay when its rest is blanked.
const BLOCKS: [&str; 3] = ["BEGIN", "CASE", "END"];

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
const STATEMENTS: [&str; 6] = ["GO", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER"];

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

    /// Closes the innermost level, one operand of the level around it, whose new height this gives.
    fn close(&mut self) -> usize {
        if self.0.len() == 1 {
            return 0;
        }
        let height = self.0.pop().map_or(0, Level::height) + 1;
        let around = self.innermost();
        around.operand = around.operand.max(height);
        around.operand
    }
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

/// Where the quoted text that opens at `from` closes, a doubled quote not closing it.
fn closing_quote(bytes: &[u8], from: usize) -> usize {
    let quote = bytes[from];
    let mut i = from + 1;
    while i < bytes.len() {
        if bytes[i] == quote {
            if bytes.get(i + 1) != Some(&quote) {
                return i;
            }
            i += 1;
        }
        i += 1;
    }
    bytes.len()
}

/// Where `end` next starts in `bytes` from `from` on, or their end.
fn next(bytes: &[u8], from: usize, end: &[u8]) -> usize {
    let from = from.min(bytes.len());
    bytes[from..]
        .windows(end.len())
        .position(|w| w == end)
        .map_or(bytes.len(), |at| from + at)
}

/// Whether the byte at `at` is alone on its line: Oracle's scripts end a statement with such a `/`.
fn alone_on_line(bytes: &[u8], at: usize) -> bool {
    let blank = |b: &&u8| **b != b'\n' && b.is_ascii_whitespace();
    let before = bytes[..at].iter().rev().find(|b| !blank(b));
    let after = bytes[at + 1..].iter().find(|b| !blank(b));
    [before, after]
        .iter()
        .all(|b| b.is_none_or(|b| *b == b'\n'))
}

/// `text` as the parser may read it: a statement whose operands make a tree deeper than `MAX_DEPTH`
/// is made unreadable from there and its rest blanked, as the parser takes time in the square of the
/// tokens on a line. Nothing else changes, and every offset is kept.
pub fn bounded(text: &str) -> Cow<'_, str> {
    if text.len() <= MAX_DEPTH {
        return Cow::Borrowed(text);
    }
    let bytes = text.as_bytes();
    let mut out: Option<Vec<u8>> = None;
    // Whether the rest of the statement is being blanked.
    let mut blanking = false;
    let mut levels = Levels::new();
    // A function's body may be a string, `AS '...'`: its text is read as SQL of its own.
    let mut after_as = false;
    let mut body_end = None;
    let mut i = 0;
    while i < bytes.len() {
        let at = i;
        let was_after_as = std::mem::take(&mut after_as);
        i += 1;
        let mut blank = blanking;
        let height = match bytes[at] {
            _ if body_end == Some(at) => {
                blanking = false;
                0
            }
            b if b.is_ascii_whitespace() => {
                after_as = was_after_as;
                blank = false;
                0
            }
            b'-' if bytes.get(i) == Some(&b'-') => {
                i = next(bytes, i, b"\n");
                0
            }
            b'/' if bytes.get(i) == Some(&b'*') => {
                i = next(bytes, i + 1, b"*/") + 2;
                0
            }
            b'\'' if was_after_as && body_end.is_none_or(|end| end < at) => {
                body_end = Some(closing_quote(bytes, at));
                blank = false;
                0
            }
            b'\'' | b'"' | b'`' => {
                i = closing_quote(bytes, at) + 1;
                0
            }
            b'(' => {
                levels.0.push(Level::default());
                blank = false;
                0
            }
            b')' => {
                blank = false;
                while levels.innermost().case {
                    levels.close();
                }
                levels.close()
            }
            b',' => {
                levels.innermost().next_expression();
                0
            }
            b';' => {
                levels = Levels::new();
                blanking = false;
                0
            }
            b'/' if alone_on_line(bytes, at) => {
                levels = Levels::new();
                blanking = false;
                0
            }
            b if b"+-*/%|&^<>=!~:".contains(&b) => {
                while bytes.get(i).is_some_and(|b| b"*/%|&^<>=!~:".contains(b)) {
                    i += 1;
                }
                levels.innermost().operator()
            }
            b if is_word_byte(b) => {
                while bytes.get(i).is_some_and(|b| is_word_byte(*b)) {
                    i += 1;
                }
                let is = |words: &[&str]| {
                    words
                        .iter()
                        .any(|w| w.as_bytes().eq_ignore_ascii_case(&bytes[at..i]))
                };
                after_as = is(&["AS"]);
                blank &= bytes[at] != b'$' && !is(&BLOCKS);
                if is(&["AND"]) {
                    levels.innermost().and()
                } else if is(&["OR"]) {
                    levels.innermost().or()
                } else if is(&WORD_OPERATORS) {
                    levels.innermost().operator()
                } else if is(&SET_OPERATORS) {
                    levels.innermost().set_operator()
                } else if is(&CLAUSES) {
                    levels.innermost().next_expression();
                    0
                } else if is(&["CASE"]) {
                    levels.0.push(Level {
                        case: true,
                        ..Level::default()
                    });
                    0
                } else if is(&["END"]) && levels.innermost().case {
                    levels.close()
                } else {
                    if is(&STATEMENTS) && levels.0.len() == 1 {
                        levels = Levels::new();
                        blanking = false;
                    }
                    0
                }
            }
            _ => 0,
        };
        if blank && blanking {
            let rest = out.get_or_insert_with(|| bytes.to_vec());
            let end = i.min(bytes.len());
            for b in rest[at..end].iter_mut().filter(|b| b.is_ascii_graphic()) {
                *b = b' ';
            }
        } else if height > MAX_DEPTH && !blanking {
            out.get_or_insert_with(|| bytes.to_vec())[at] = UNREADABLE;
            blanking = true;
        }
    }
    match out {
        None => Cow::Borrowed(text),
        // Only a byte that is a character of its own is written over.
        Some(out) => Cow::Owned(String::from_utf8(out).unwrap_or_default()),
    }
}

#[cfg(test)]
mod tests {
    use super::bounded;
    use crate::depth::{MAX_DEPTH, on_deep_stack};
    use crate::extract_file;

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
}
