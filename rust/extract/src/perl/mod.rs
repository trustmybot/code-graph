//! Perl, read by patterns as src/languages/perl/index.ts reads it: subs, constants and the packages
//! they sit in. Each named sub with a body is a function (`perl_subs`), and each `use constant NAME
//! => ...` or `use constant { A => ..., B => ... }` name a global variable. A leading underscore
//! marks a name private (exported 0).
mod code;

use crate::collector::Collector;
use crate::contract::{ExtractedSymbol, Extraction, labels};
use crate::js::{
    DOC_MAX, clip, is_line_terminator, is_space, is_space_unit, is_word, one_line, text_of,
};
use crate::kit::{after_last_banner, hash_file_row};
use crate::md5_hex::md5_hex;
use code::perl_code;

// Code blocks Perl runs on its own (perlmod, "BEGIN, UNITCHECK, CHECK, INIT and END"), with `sub` or
// without: no code calls them, so they are no function.
const SPECIAL_BLOCKS: [&str; 5] = ["BEGIN", "UNITCHECK", "CHECK", "INIT", "END"];
// Subs Perl's own lexer lets be written without `sub` at the start of a statement, `AUTOLOAD {…}`.
const BARE_SUBS: [&str; 2] = ["AUTOLOAD", "DESTROY"];
// What before a word makes it a name, not a keyword: a sigil, an arrow, a reference.
const NOT_KEYWORD_AFTER: [&str; 8] = ["$", "@", "%", "&", "*", "->", "\\", "#"];

/// Whether a line is a `#` comment, `/^\s*#/`.
fn is_hash_comment(line: &str) -> bool {
    line.trim_start_matches(is_space).starts_with('#')
}

/// The `#` comment block whose last row is right above row `at` (from 0), with no blank row
/// between, from after its last banner line on; never the shebang.
fn hash_comment_doc(lines: &[String], at: usize) -> String {
    let mut block: Vec<&str> = Vec::new();
    for line in lines[..at.min(lines.len())].iter().rev() {
        if !is_hash_comment(line) || line.starts_with("#!") {
            break;
        }
        block.insert(0, line);
    }
    let text: Vec<String> = after_last_banner(&block)
        .iter()
        .map(|l| {
            let rest = l.trim_start_matches(is_space).trim_start_matches('#');
            format!(" {rest}")
        })
        .collect();
    clip(&one_line(&text.join(" ")), DOC_MAX)
}

/// Whether `word` starts `s` with no word character right after it (`\b`).
fn starts_with_word(s: &str, word: &str) -> bool {
    s.strip_prefix(word)
        .is_some_and(|rest| !rest.starts_with(is_word))
}

/// The rows of Perl code: POD blocks and everything after __END__/__DATA__ blank out, so line
/// numbers still match the file.
fn perl_code_lines(src: &str) -> Vec<String> {
    let mut pod = false;
    let mut done = false;
    src.split('\n')
        .map(|l| {
            if done {
                return String::new();
            }
            let end_marker = ["__END__", "__DATA__"].iter().any(|tag| {
                l.strip_prefix(tag)
                    .is_some_and(|rest| rest.chars().all(is_space))
            });
            if end_marker {
                done = true;
                return String::new();
            }
            if pod {
                if starts_with_word(l, "=cut") {
                    pod = false;
                }
                return String::new();
            }
            if l.starts_with('=') && l[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                pod = !starts_with_word(l, "=cut");
                return String::new();
            }
            l.to_string()
        })
        .collect()
}

/// A token of Perl's code, with its offset in UTF-16 code units and its row from 1.
struct Token {
    text: String,
    at: usize,
    line: u32,
}

fn is_letter_unit(u: u16) -> bool {
    u < 128 && ((u as u8).is_ascii_alphabetic() || u == u16::from(b'_'))
}

fn is_word_unit(u: u16) -> bool {
    u < 128 && is_word(u as u8 as char)
}

fn is_digit_unit(u: u16) -> bool {
    u < 128 && (u as u8).is_ascii_digit()
}

/// The length of a token at `p`: a name, `Foo::bar` or `::bar` among them; a number or a version;
/// a two-character operator; any other code unit.
fn token_len(code: &[u16], p: usize) -> usize {
    let at = |k: usize| code.get(k).copied().unwrap_or(0);
    let colons = |k: usize| at(k) == u16::from(b':') && at(k + 1) == u16::from(b':');
    let word_from = if colons(p) && is_letter_unit(at(p + 2)) {
        Some(p + 2)
    } else if is_letter_unit(at(p)) {
        Some(p)
    } else {
        None
    };
    if let Some(mut q) = word_from {
        q += 1;
        while is_word_unit(at(q)) {
            q += 1;
        }
        while colons(q) && is_word_unit(at(q + 2)) {
            q += 2;
            while is_word_unit(at(q)) {
                q += 1;
            }
        }
        if colons(q) {
            q += 2;
        }
        return q - p;
    }
    if is_digit_unit(at(p)) {
        let mut q = p + 1;
        while is_digit_unit(at(q)) || at(q) == u16::from(b'.') || at(q) == u16::from(b'_') {
            q += 1;
        }
        return q - p;
    }
    if (at(p) == u16::from(b'=') || at(p) == u16::from(b'-')) && at(p + 1) == u16::from(b'>') {
        return 2;
    }
    1
}

/// The tokens of Perl's code, with their rows.
fn perl_tokens(code: &[u16]) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut line = 1;
    let mut p = 0;
    while p < code.len() {
        if is_space_unit(code[p]) {
            if code[p] == u16::from(b'\n') {
                line += 1;
            }
            p += 1;
            continue;
        }
        let len = token_len(code, p);
        tokens.push(Token {
            text: text_of(&code[p..p + len]),
            at: p,
            line,
        });
        p += len;
    }
    tokens
}

/// A named sub with a body: where its `sub` (or `method`) and its `{` are, and the rows it spans.
struct PerlSub {
    name: String,
    start: u32,
    at: usize,
    brace: usize,
    end: u32,
}

/// `main::name`, `::name` and a bare name in `main` are all the bare name; a name written with `::`
/// is already whole; any other is its package's.
fn qualified_sub_name(name: &str, pkg: &str) -> String {
    let whole = if name.contains("::") {
        name.to_string()
    } else {
        format!("{pkg}::{name}")
    };
    without_main(&whole).to_string()
}

/// `s.replace(/^(?:main)?::/, '')`.
fn without_main(s: &str) -> &str {
    s.strip_prefix("main::")
        .or_else(|| s.strip_prefix("::"))
        .unwrap_or(s)
}

struct Frame {
    pkg: String,
    in_class: bool,
    sub: Option<usize>,
}

/// Every named sub with a body, by perlsub, perlmod and perlclass (`perlSubs`): `sub NAME` with any
/// prototype, signature and attributes, then `{`; `AUTOLOAD {` and `DESTROY {` at a statement's
/// start; and `method NAME` the same way inside a class. A sub is named for the package in force
/// where it is written. A forward declaration, an anonymous sub and a special block are none.
fn perl_subs(code: &[u16]) -> Vec<PerlSub> {
    let tokens = perl_tokens(code);
    let mut subs: Vec<PerlSub> = Vec::new();
    let mut frames = vec![Frame {
        pkg: "main".to_string(),
        in_class: false,
        sub: None,
    }];
    let text = |k: isize| -> &str {
        usize::try_from(k)
            .ok()
            .and_then(|k| tokens.get(k))
            .map_or("", |t| t.text.as_str())
    };
    let is_name = |k: isize| {
        let t = text(k);
        let t = t.strip_prefix("::").unwrap_or(t);
        t.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
    };
    // The token after the parentheses opened at `k`.
    let past_parens = |k: isize| -> isize {
        let mut depth = 0;
        for j in k..tokens.len() as isize {
            match text(j) {
                "(" => depth += 1,
                ")" => {
                    depth -= 1;
                    if depth == 0 {
                        return j + 1;
                    }
                }
                _ => {}
            }
        }
        tokens.len() as isize
    };
    // The token after any prototypes, signatures and attributes from `k` on, in any order.
    let past_signature = |k: isize| -> isize {
        let mut j = k;
        loop {
            if text(j) == "(" {
                j = past_parens(j);
            } else if text(j) == ":" && is_name(j + 1) {
                j = if text(j + 2) == "(" {
                    past_parens(j + 2)
                } else {
                    j + 2
                };
            } else {
                return j;
            }
        }
    };
    let mut k: isize = 0;
    while (k as usize) < tokens.len() {
        let word = text(k);
        let top = frames.last().expect("the file's frame stays");
        let (top_pkg, top_in_class) = (top.pkg.clone(), top.in_class);
        if word == "{" {
            frames.push(Frame {
                pkg: top_pkg,
                in_class: top_in_class,
                sub: None,
            });
            k += 1;
            continue;
        }
        if word == "}" {
            if frames.len() > 1
                && let Some(sub) = frames.pop().and_then(|f| f.sub)
            {
                subs[sub].end = tokens[k as usize].line;
            }
            k += 1;
            continue;
        }
        let keyword = !NOT_KEYWORD_AFTER.contains(&text(k - 1)) && text(k + 1) != "=>";
        if !keyword {
            k += 1;
            continue;
        }
        if (word == "package" || word == "class") && is_name(k + 1) {
            let pkg = match without_main(text(k + 1)) {
                "" => "main".to_string(),
                pkg => pkg.to_string(),
            };
            let mut j = k + 2;
            let version = text(j);
            if version
                .strip_prefix('v')
                .unwrap_or(version)
                .starts_with(|c: char| c.is_ascii_digit())
            {
                j += 1;
            }
            let in_class = word == "class";
            if in_class {
                j = past_signature(j);
            }
            if text(j) == ";" {
                let top = frames.last_mut().expect("the file's frame stays");
                top.pkg = pkg;
                top.in_class = in_class;
            } else if text(j) == "{" {
                frames.push(Frame {
                    pkg,
                    in_class,
                    sub: None,
                });
            } else {
                k += 1;
                continue;
            }
            k = j + 1;
            continue;
        }
        let statement_start = k == 0 || [";", "{", "}"].contains(&text(k - 1));
        let bare = BARE_SUBS.contains(&word) && statement_start && text(k + 1) == "{";
        if bare || ((word == "sub" || (word == "method" && top_in_class)) && is_name(k + 1)) {
            let j = if bare { k + 1 } else { past_signature(k + 2) };
            if text(j) != "{" {
                k += 1;
                continue;
            }
            let name = if bare { word } else { text(k + 1) };
            let mut frame = Frame {
                pkg: top_pkg.clone(),
                in_class: top_in_class,
                sub: None,
            };
            if !SPECIAL_BLOCKS.contains(&name) {
                subs.push(PerlSub {
                    name: qualified_sub_name(name, &top_pkg),
                    start: tokens[k as usize].line,
                    at: tokens[k as usize].at,
                    brace: tokens[j as usize].at,
                    end: 0,
                });
                frame.sub = Some(subs.len() - 1);
            }
            frames.push(frame);
            k = j + 1;
            continue;
        }
        k += 1;
    }
    let last_line = u32::try_from(code.iter().filter(|&&u| u == u16::from(b'\n')).count() + 1)
        .unwrap_or(u32::MAX);
    for sub in &mut subs {
        if sub.end == 0 {
            sub.end = last_line;
        }
    }
    subs
}

/// The end of `\s*['"]?([A-Za-z_]\w*)['"]?\s*=>` at `j` of `line`, and the name, if it matches there.
fn block_key_at(line: &[char], j: usize) -> Option<(String, usize)> {
    let at = |k: usize| line.get(k).copied();
    let mut k = j;
    while at(k).is_some_and(is_space) {
        k += 1;
    }
    let quote = |c: Option<char>| c == Some('\'') || c == Some('"');
    if quote(at(k)) {
        k += 1;
    }
    if !at(k).is_some_and(|c| c.is_ascii_alphabetic() || c == '_') {
        return None;
    }
    let name_start = k;
    while at(k).is_some_and(is_word) {
        k += 1;
    }
    let name: String = line[name_start..k].iter().collect();
    if quote(at(k)) {
        k += 1;
    }
    while at(k).is_some_and(is_space) {
        k += 1;
    }
    (at(k) == Some('=') && at(k + 1) == Some('>')).then_some((name, k + 2))
}

/// The keys of a `use constant { A => ..., B => ... };` block opened at (row, col), each with its
/// row: a key is a bareword or quoted name before `=>` at brace depth 1, first in the block or after
/// a comma; and the row the block closes on.
fn perl_constant_keys(lines: &[String], row: usize, col: usize) -> (Vec<(String, usize)>, usize) {
    let mut keys = Vec::new();
    let mut depth: i64 = 0;
    let mut expect_key = false;
    for (i, line) in lines.iter().enumerate().skip(row) {
        let line: Vec<char> = line.chars().collect();
        let mut quote: Option<char> = None;
        let mut j = if i == row { col } else { 0 };
        while j < line.len() {
            let ch = line[j];
            if let Some(q) = quote {
                if ch == '\\' {
                    j += 1;
                } else if ch == q {
                    quote = None;
                }
                j += 1;
                continue;
            }
            if ch == '#' {
                break;
            }
            if depth == 1 && expect_key {
                if let Some((name, end)) = block_key_at(&line, j) {
                    keys.push((name, i));
                    j = end;
                    expect_key = false;
                    continue;
                }
                if !is_space(ch) {
                    expect_key = false;
                }
            }
            match ch {
                '"' | '\'' => quote = Some(ch),
                '{' | '(' | '[' => {
                    depth += 1;
                    if depth == 1 {
                        expect_key = true;
                    }
                }
                '}' | ')' | ']' => {
                    depth -= 1;
                    if depth == 0 {
                        return (keys, i);
                    }
                }
                ',' if depth == 1 => expect_key = true,
                _ => {}
            }
            j += 1;
        }
    }
    (keys, lines.len().saturating_sub(1))
}

/// Where `;\s*(#.*)?$` first matches in `s`: a `;` with only blanks after it, or a comment that
/// reaches the end with no line terminator.
fn semicolon_tail(s: &str) -> Option<usize> {
    s.char_indices()
        .filter(|&(_, c)| c == ';')
        .find_map(|(p, _)| {
            let rest = s[p + 1..].trim_start_matches(is_space);
            let ends = rest.is_empty()
                || rest
                    .strip_prefix('#')
                    .is_some_and(|comment| !comment.chars().any(is_line_terminator));
            ends.then_some(p)
        })
}

/// The text after `^\s*use\s+constant\s+`, and where a `{` or a name starts there, when a line opens
/// a constant (`PERL_CONST`): the name of `NAME =>`, or none for a `{` block.
fn constant_at(line: &str) -> Option<(Option<String>, usize)> {
    let chars: Vec<char> = line.chars().collect();
    let mut k = chars.iter().take_while(|&&c| is_space(c)).count();
    for word in ["use", "constant"] {
        let w: Vec<char> = word.chars().collect();
        if chars.get(k..k + w.len()) != Some(w.as_slice()) {
            return None;
        }
        k += w.len();
        let blanks = chars[k..].iter().take_while(|&&c| is_space(c)).count();
        if blanks == 0 {
            return None;
        }
        k += blanks;
    }
    if let Some((name, _)) = name_arrow_at(&chars, k) {
        return Some((Some(name), k));
    }
    (chars.get(k) == Some(&'{')).then_some((None, k))
}

/// `([A-Za-z_]\w*)\s*=>` at `k`.
fn name_arrow_at(chars: &[char], k: usize) -> Option<(String, usize)> {
    if !chars
        .get(k)
        .is_some_and(|c| c.is_ascii_alphabetic() || *c == '_')
    {
        return None;
    }
    let len = chars[k..].iter().take_while(|&&c| is_word(c)).count();
    let mut e = k + len;
    while chars.get(e).is_some_and(|&c| is_space(c)) {
        e += 1;
    }
    (chars.get(e) == Some(&'=') && chars.get(e + 1) == Some(&'>'))
        .then(|| (chars[k..k + len].iter().collect(), e + 2))
}

fn line_of(row: usize) -> u32 {
    u32::try_from(row + 1).unwrap_or(u32::MAX)
}

fn exported(name: &str) -> u32 {
    u32::from(!(name.starts_with('_') || name.contains("::_")))
}

/// The extraction of the Perl file at `rel_path` with text `src`, as `extractFile` gives it for the
/// perl module.
pub fn extract_perl(rel_path: &str, src: &str) -> Extraction {
    let units: Vec<u16> = src.encode_utf16().collect();
    let lines = perl_code_lines(src);
    let body = |from: usize, to: usize| {
        let to = (to + 1).min(lines.len());
        let kept: Vec<&str> = lines[from.min(to)..to]
            .iter()
            .filter(|l| !is_hash_comment(l))
            .map(String::as_str)
            .collect();
        md5_hex(&one_line(&kept.join("\n")))
    };
    let mut found: Vec<(ExtractedSymbol, Option<String>)> = Vec::new();
    for sub in perl_subs(&perl_code(&units)) {
        let start_row = sub.start as usize - 1;
        let key = format!("function\u{0}{}\u{0}{}:{}", sub.name, sub.start, sub.at);
        found.push((
            ExtractedSymbol {
                kind: labels::FUNCTION.to_string(),
                qualified_name: sub.name.clone(),
                signature: clip(
                    &one_line(&text_of(&units[sub.at..sub.brace.max(sub.at)])),
                    200,
                ),
                doc: hash_comment_doc(&lines, start_row),
                start_line: sub.start,
                end_line: sub.end,
                body_hash: body(start_row, sub.end as usize - 1),
                exported: exported(&sub.name),
                parent: None,
                ..Default::default()
            },
            Some(key),
        ));
    }
    let mut i = 0;
    while i < lines.len() {
        let line = &lines[i];
        let Some((name, brace)) = constant_at(line) else {
            i += 1;
            continue;
        };
        if let Some(name) = name {
            let mut end = i;
            while end + 1 < lines.len() && semicolon_tail(&lines[end]).is_none() {
                end += 1;
            }
            let joined = lines[i..=end].join(" ");
            let mut statement = after_use_constant(&joined).to_string();
            if let Some(p) = semicolon_tail(&statement) {
                statement.truncate(p);
            }
            found.push((
                ExtractedSymbol {
                    kind: labels::GLOBAL_VARIABLE.to_string(),
                    qualified_name: name.clone(),
                    signature: clip(&one_line(&statement), 200),
                    doc: hash_comment_doc(&lines, i),
                    start_line: line_of(i),
                    end_line: line_of(end),
                    body_hash: body(i, end),
                    exported: exported(&name),
                    parent: None,
                    ..Default::default()
                },
                None,
            ));
            i += 1;
            continue;
        }
        let (keys, block_end) = perl_constant_keys(&lines, i, brace);
        for (name, row) in keys {
            let own = one_line(&lines[row]);
            let doc = match hash_comment_doc(&lines, row) {
                doc if doc.is_empty() => hash_comment_doc(&lines, i),
                doc => doc,
            };
            found.push((
                ExtractedSymbol {
                    kind: labels::GLOBAL_VARIABLE.to_string(),
                    qualified_name: name.clone(),
                    signature: clip(own.strip_suffix(',').unwrap_or(&own), 200),
                    doc,
                    start_line: line_of(row),
                    end_line: line_of(row),
                    body_hash: md5_hex(&own),
                    exported: exported(&name),
                    parent: None,
                    ..Default::default()
                },
                None,
            ));
        }
        i = block_end + 1;
    }
    found.sort_by_key(|(symbol, _)| symbol.start_line);
    let mut out = Collector::with_file(hash_file_row(rel_path, src));
    for (symbol, key) in found {
        out.symbol(symbol, key);
    }
    out.finish()
}

/// `s.replace(/^\s*use\s+constant\s+/, '')`.
fn after_use_constant(s: &str) -> &str {
    let rest = s.trim_start_matches(is_space);
    let Some(rest) = rest.strip_prefix("use") else {
        return s;
    };
    let after = rest.trim_start_matches(is_space);
    if after.len() == rest.len() {
        return s;
    }
    let Some(rest) = after.strip_prefix("constant") else {
        return s;
    };
    let after = rest.trim_start_matches(is_space);
    if after.len() == rest.len() {
        return s;
    }
    after
}

#[cfg(test)]
mod tests {
    use super::{extract_perl, semicolon_tail};

    fn symbols(src: &str) -> Vec<(String, String, u32, u32)> {
        extract_perl("lib/X.pm", src).symbols[1..]
            .iter()
            .map(|s| {
                (
                    s.kind.clone(),
                    s.qualified_name.clone(),
                    s.start_line,
                    s.end_line,
                )
            })
            .collect()
    }

    fn row(kind: &str, name: &str, start: u32, end: u32) -> (String, String, u32, u32) {
        (kind.to_string(), name.to_string(), start, end)
    }

    #[test]
    fn subs_are_named_for_their_package() {
        let src = "package Shop;\n# Weighs.\nsub weigh { 1 }\nsub later;\n{\n  package Back;\n  sub stock {\n  }\n}\nsub main::helper { 2 }\nBEGIN { 3 }\n";
        assert_eq!(
            symbols(src),
            vec![
                row("function", "Shop::weigh", 3, 3),
                row("function", "Back::stock", 7, 8),
                row("function", "helper", 10, 10)
            ]
        );
        let extraction = extract_perl("lib/X.pm", src);
        assert_eq!(extraction.symbols[1].doc, "Weighs.");
        assert_eq!(extraction.symbols[1].signature, "sub weigh");
        assert!(extraction.symbols[1..].iter().all(|s| s.parent == Some(0)));
    }

    #[test]
    fn constants_one_by_one_and_in_a_block_are_global_variables() {
        let src = "use constant LIMIT => 10;\nuse constant {\n  _HIDDEN => 1,\n  'SHOWN' => 2,\n};\nuse constant LIMIT => 11;\n";
        assert_eq!(
            symbols(src),
            vec![
                row("global_variable", "LIMIT", 1, 1),
                row("global_variable", "_HIDDEN", 3, 3),
                row("global_variable", "SHOWN", 4, 4)
            ]
        );
        let extraction = extract_perl("lib/X.pm", src);
        assert_eq!(extraction.symbols[1].signature, "LIMIT => 10");
        assert_eq!(extraction.symbols[2].exported, 0);
        assert_eq!(extraction.symbols[3].signature, "'SHOWN' => 2");
    }

    #[test]
    fn a_statement_ends_at_a_semicolon_with_only_a_comment_after_it() {
        assert_eq!(semicolon_tail("a; b; # c"), Some(4));
        assert_eq!(semicolon_tail("a; b"), None);
        assert_eq!(semicolon_tail("a; # c\r"), None);
    }

    #[test]
    fn signatures_cut_utf16_offsets_of_the_file() {
        let src = "my $s = '😀';\nsub greet ($n) { 1 }\n";
        let extraction = extract_perl("x.pl", src);
        assert_eq!(extraction.symbols[1].signature, "sub greet ($n)");
    }
}
