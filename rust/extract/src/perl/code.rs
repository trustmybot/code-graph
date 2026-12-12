//! src/languages/perl/code.ts: Perl's code apart from its text. Every UTF-16 code unit that is not
//! code (POD, comments, everything after __END__ or __DATA__, here-document bodies, and the inside of
//! quoted strings, quote-like operators and regexes) turns into a space. Newlines stay, so offsets
//! and line numbers still match the file.
use crate::js::is_space_unit;

// The quote-like operators of perlop, "Quote and Quote-like Operators"; the last three take two parts.
const QUOTE_OPS: [&str; 8] = ["q", "qq", "qw", "qr", "m", "s", "tr", "y"];
const TWO_PARTS: [&str; 3] = ["s", "tr", "y"];
// Words after which a term, not an operator, comes, so a `/` there opens a regex.
const TERM_AFTER: [&str; 25] = [
    "and", "or", "not", "xor", "if", "elsif", "unless", "while", "until", "return", "split",
    "grep", "map", "join", "push", "unshift", "when", "x", "lt", "gt", "le", "ge", "eq", "ne",
    "cmp",
];
// Characters after which a term comes: an operator or an opening bracket.
const TERM_AFTER_CHAR: &str = "(,=!~{;[|&?:+-*<>^.%";

const NL: u16 = b'\n' as u16;

fn unit(c: char) -> u16 {
    c as u16
}

fn closing(open: u16) -> Option<u16> {
    match char::from_u32(u32::from(open)) {
        Some('(') => Some(unit(')')),
        Some('[') => Some(unit(']')),
        Some('{') => Some(unit('}')),
        Some('<') => Some(unit('>')),
        _ => None,
    }
}

fn is_ascii_letter(u: u16) -> bool {
    u < 128 && (u as u8).is_ascii_alphabetic()
}

fn is_word_unit(u: u16) -> bool {
    u < 128 && ((u as u8).is_ascii_alphanumeric() || u == unit('_'))
}

fn in_set(u: u16, set: &str) -> bool {
    u < 128 && set.contains(u as u8 as char)
}

/// Whether the units at `at` spell `word`.
fn spells(src: &[u16], at: usize, word: &str) -> bool {
    word.encode_utf16()
        .enumerate()
        .all(|(k, w)| src.get(at + k) == Some(&w))
}

struct Scan<'a> {
    src: &'a [u16],
    out: Vec<u16>,
}

impl Scan<'_> {
    fn n(&self) -> usize {
        self.src.len()
    }

    fn blank(&mut self, from: usize, to: usize) {
        for k in from..to.min(self.n()) {
            if self.out[k] != NL {
                self.out[k] = unit(' ');
            }
        }
    }

    /// The index after the delimiter closing a run opened just before `from`; brackets nest, a backslash escapes.
    fn close_of(&self, from: usize, open: u16) -> usize {
        let close = closing(open).unwrap_or(open);
        let mut depth = 1;
        let mut j = from;
        while j < self.n() {
            let c = self.src[j];
            if c == unit('\\') {
                j += 1;
            } else if c == close {
                depth -= 1;
                if depth == 0 {
                    return j + 1;
                }
            } else if c == open && open != close {
                depth += 1;
            }
            j += 1;
        }
        self.n()
    }

    fn line_end(&self, from: usize) -> usize {
        self.src
            .get(from..)
            .and_then(|rest| rest.iter().position(|&u| u == NL))
            .map_or(self.n(), |k| from + k)
    }

    /// A quoted run opened by `open` at `at`: its inside blanked; the index after it.
    fn quoted(&mut self, at: usize, open: u16) -> usize {
        let end = self.close_of(at + 1, open);
        self.blank(at + 1, end.saturating_sub(1));
        end
    }

    fn skip_space(&self, from: usize) -> usize {
        let mut j = from;
        while j < self.n() && is_space_unit(self.src[j]) {
            j += 1;
        }
        j
    }

    fn after_flags(&self, from: usize) -> usize {
        let mut end = from;
        while end < self.n() && self.src[end] < 128 && (self.src[end] as u8).is_ascii_lowercase() {
            end += 1;
        }
        end
    }
}

/// `<<(~?)(?:"([^"\n]*)"|'([^'\n]*)'|([A-Za-z_]\w*))` at `i`: whether the tag is indented, the tag,
/// and the index after it.
fn heredoc_at(src: &[u16], i: usize) -> Option<(bool, Vec<u16>, usize)> {
    let mut j = i + 2;
    let indented = src.get(j) == Some(&unit('~'));
    if indented {
        j += 1;
    }
    let c = *src.get(j)?;
    if c == unit('"') || c == unit('\'') {
        let len = src[j + 1..].iter().position(|&u| u == c || u == NL)?;
        if src[j + 1 + len] != c {
            return None;
        }
        return Some((indented, src[j + 1..j + 1 + len].to_vec(), j + len + 2));
    }
    if !(is_ascii_letter(c) || c == unit('_')) {
        return None;
    }
    let len = src[j..].iter().take_while(|&&u| is_word_unit(u)).count();
    Some((indented, src[j..j + len].to_vec(), j + len))
}

/// `perlCode`: the source with every code unit that is not code turned into a space.
pub fn perl_code(src: &[u16]) -> Vec<u16> {
    let mut s = Scan {
        src,
        out: src.to_vec(),
    };
    let n = src.len();
    let mut heredocs: Vec<(Vec<u16>, bool)> = Vec::new();
    // The last significant code unit, or `w` after a word; `None` before any.
    let mut last: Option<u16> = None;
    let mut last_word: Vec<u16> = Vec::new();
    let mut i = 0;
    let mut line_start = true;
    while i < n {
        if line_start {
            line_start = false;
            if src[i] == unit('=') && src.get(i + 1).is_some_and(|&u| is_ascii_letter(u)) {
                let mut j = i;
                while j < n && !cut_at(src, j) {
                    j = s.line_end(j) + 1;
                }
                let end = s.line_end(j).min(n);
                s.blank(i, end);
                i = end;
                continue;
            }
            if end_marker_at(src, i) {
                s.blank(i, n);
                break;
            }
        }
        let ch = src[i];
        let before = if i > 0 { Some(src[i - 1]) } else { None };
        if ch == NL {
            i += 1;
            line_start = true;
            for (tag, indented) in &heredocs {
                while i < n {
                    let end = s.line_end(i);
                    let mut row = &src[i..end];
                    if row.last() == Some(&unit('\r')) {
                        row = &row[..row.len() - 1];
                    }
                    let row = if *indented {
                        let lead = row.iter().take_while(|&&u| is_space_unit(u)).count();
                        &row[lead..]
                    } else {
                        row
                    };
                    let done = row == tag.as_slice();
                    s.blank(i, end);
                    i = end + 1;
                    if done {
                        break;
                    }
                }
            }
            heredocs.clear();
            continue;
        }
        if is_space_unit(ch) {
            i += 1;
            continue;
        }
        if ch == unit('#') && before != Some(unit('$')) {
            let end = s.line_end(i);
            s.blank(i, end);
            i = end;
            continue;
        }
        if (ch == unit('"') || ch == unit('\'') || ch == unit('`')) && before != Some(unit('$')) {
            i = s.quoted(i, ch);
            last = Some(unit('"'));
            continue;
        }
        if (is_ascii_letter(ch) || ch == unit('_')) && !before.is_some_and(is_word_unit) {
            let len = src[i..].iter().take_while(|&&u| is_word_unit(u)).count();
            let w = &src[i..i + len];
            let word = String::from_utf16_lossy(w);
            let after = i + len;
            let named = before.is_some_and(|b| in_set(b, "$@%&*:-"))
                || (before == Some(unit('>')) && i >= 2 && src[i - 2] == unit('-'))
                || (last == Some(unit('w'))
                    && last_word == "sub".encode_utf16().collect::<Vec<_>>());
            if QUOTE_OPS.contains(&word.as_str()) && !named {
                let at = s.skip_space(after);
                let d = src.get(at).copied();
                let delimiter = d.is_some_and(|d| {
                    !(is_word_unit(d) || is_space_unit(d) || in_set(d, ";)]}>"))
                        && !(d == unit('=') && src.get(at + 1) == Some(&unit('>')))
                        && !(d == unit('#') && at > after)
                });
                if let Some(d) = d.filter(|_| delimiter) {
                    let mut end = s.quoted(at, d);
                    if TWO_PARTS.contains(&word.as_str()) {
                        if closing(d).is_some() {
                            let second = s.skip_space(end);
                            let open = src.get(second).copied().unwrap_or(d);
                            end = s.quoted(second, open);
                        } else {
                            end = s.quoted(end - 1, d);
                        }
                    }
                    end = s.after_flags(end);
                    last = Some(unit('"'));
                    i = end;
                    continue;
                }
            }
            last = Some(unit('w'));
            // A variable's or a method's name is a term, never an operator such as `x`.
            last_word = if named { Vec::new() } else { w.to_vec() };
            i = after;
            continue;
        }
        if ch == unit('<')
            && src.get(i + 1) == Some(&unit('<'))
            && let Some((indented, tag, end)) = heredoc_at(src, i)
        {
            heredocs.push((tag, indented));
            s.blank(i + 2, end);
            last = Some(unit('"'));
            i = end;
            continue;
        }
        if ch == unit('/') {
            let term = match last {
                None => true,
                Some(l) if l == unit('w') => {
                    let word = String::from_utf16_lossy(&last_word);
                    TERM_AFTER.contains(&word.as_str())
                }
                Some(l) => in_set(l, TERM_AFTER_CHAR),
            };
            if term {
                let end = s.quoted(i, unit('/'));
                i = s.after_flags(end);
                last = Some(unit('"'));
                continue;
            }
        }
        last = Some(ch);
        i += 1;
    }
    s.out
}

/// Whether `word` is at `at` with no word character right after it (`\b`).
fn word_at(src: &[u16], at: usize, word: &str) -> bool {
    spells(src, at, word) && src.get(at + word.len()).is_none_or(|&u| !is_word_unit(u))
}

/// `/^=cut\b/` on the units at `j`.
fn cut_at(src: &[u16], j: usize) -> bool {
    word_at(src, j, "=cut")
}

/// `/^__(END|DATA)__\b/` on the units at `i`.
fn end_marker_at(src: &[u16], i: usize) -> bool {
    word_at(src, i, "__END__") || word_at(src, i, "__DATA__")
}

#[cfg(test)]
mod tests {
    use super::perl_code;

    fn code(src: &str) -> String {
        let units: Vec<u16> = src.encode_utf16().collect();
        String::from_utf16_lossy(&perl_code(&units))
    }

    #[test]
    fn strings_comments_and_regexes_turn_to_blanks() {
        assert_eq!(code("my $s = 'a{'; # c\n"), "my $s = '  ';    \n");
        assert_eq!(code("$x =~ s{a}{b}g;"), "$x =~ s{ }{ }g;");
        assert_eq!(code("$y / 2 / 3"), "$y / 2 / 3");
        assert_eq!(code("split /,/, $x"), "split / /, $x");
    }

    #[test]
    fn pod_heredocs_and_the_end_marker_turn_to_blanks() {
        assert_eq!(code("=pod\nsub a {}\n=cut\nb"), "    \n        \n    \nb");
        assert_eq!(code("p <<EOT;\nsub a\nEOT\nc"), "p <<   ;\n     \n   \nc");
        assert_eq!(code("a\n__END__\nsub"), "a\n       \n   ");
    }
}
