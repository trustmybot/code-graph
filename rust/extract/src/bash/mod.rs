//! bash and sh, read through tree-sitter, as src/languages/bash/index.ts reads them: functions, the
//! commands they run and the files they source.
//!
//! bash has one flat function namespace: a function defined anywhere, even inside another, is a
//! function of the whole shell once its definition runs (Bash Reference Manual, "Shell Functions"),
//! so every function's parent is its file. The edges written in its body are its own.
mod repair;

use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use crate::collector::Collector;
use crate::contract::{ExtractedSymbol, Extraction, labels};
use crate::js::{is_word, one_line};
use crate::kit::hash_file_row;
use crate::md5_hex::md5_hex;
use crate::sql::{SQL_HOLE, language_marked_lines, names_sql, sql_in_code};
use crate::tree::named;
use crate::tree16::{self, Source16, doc_of, end, normalized_hash, start};
use repair::{Head, UnparsedHead, parse_repaired, unparsed_heads};

const SH_BUILTINS: &str = "echo printf local export declare readonly return exit set unset shift cd test [ [[ true false read eval exec trap wait source . if then else fi for do done while case esac cat grep sed awk tr cut head tail sort uniq wc mkdir rm cp mv ln chmod touch date sleep command type jq git basename dirname xargs find tee env mktemp pwd kill ps sqlite3 node bash sh python3 curl gh";

// What the shell puts in a string or a here-document when it runs (Bash Reference Manual, "Shell
// Expansions"): each is a value the code does not state.
const EXPANSIONS: [&str; 5] = [
    "expansion",
    "simple_expansion",
    "command_substitution",
    "arithmetic_expansion",
    "process_substitution",
];

/// `s.replace(/^["']|["']$/g, '')`.
fn strip_quotes(s: &str) -> &str {
    let quote = |c: char| c == '"' || c == '\'';
    let s = s.strip_prefix(quote).unwrap_or(s);
    s.strip_suffix(quote).unwrap_or(s)
}

/// Node's `path.basename` on a POSIX path.
fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("")
}

/// Whether a command's name is written as a plain name, `/^[A-Za-z_][\w-]*$/`.
fn is_plain_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| is_word(c) || c == '-')
}

/// The commands of a database's command-line client (`BASH_SQL_COMMANDS`): a string that is one
/// of their arguments, or a here-document handed to one, is SQL in any letter case.
const BASH_SQL_COMMANDS: [&str; 9] = [
    "psql",
    "sqlite3",
    "mysql",
    "mariadb",
    "duckdb",
    "clickhouse-client",
    "sqlcmd",
    "bq",
    "snowsql",
];

/// Whether `node` is a command of a database's client, by its name's last path part.
fn is_sql_command(node: Option<Node<'_>>, src: &Source16) -> bool {
    node.filter(|n| n.kind() == "command")
        .and_then(|n| n.child_by_field_name("name"))
        .is_some_and(|name| BASH_SQL_COMMANDS.contains(&basename(&src.text(name))))
}

/// The variable an argument expands bare, `$name`, `${name}` or either alone in double quotes.
fn bare_variable(argument: Node<'_>, src: &Source16) -> Option<String> {
    let expansion = if argument.kind() == "string" {
        match named(argument).as_slice() {
            [only] => *only,
            _ => return None,
        }
    } else {
        argument
    };
    if !matches!(expansion.kind(), "simple_expansion" | "expansion") {
        return None;
    }
    match named(expansion).as_slice() {
        [name] if name.kind() == "variable_name" => Some(src.text(*name)),
        _ => None,
    }
}

/// The variables of the file expanded bare as an argument of a database's client
/// (`sqlBoundNames`).
fn sql_bound_names(root: Node<'_>, src: &Source16) -> HashSet<String> {
    tree16::descendants_of_type(root, &["command"])
        .into_iter()
        .filter(|c| is_sql_command(Some(*c), src))
        .flat_map(|c| {
            let mut cursor = c.walk();
            c.children_by_field_name("argument", &mut cursor)
                .collect::<Vec<_>>()
        })
        .filter_map(|a| bare_variable(a, src))
        .collect()
}

/// Whether a string or here-document goes to a database's client (`sqlCallSite`): an argument of
/// its command, a here-document handed to it, or the value assigned to a variable of `bound` or to
/// one whose name says SQL (`names_sql`).
fn goes_to_sql_command(node: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    let mut value = node;
    while let Some(parent) = value.parent().filter(|p| p.kind() == "concatenation") {
        value = parent;
    }
    let Some(parent) = value.parent() else {
        return false;
    };
    match parent.kind() {
        "command" => is_sql_command(Some(parent), src),
        "heredoc_redirect" => is_sql_command(
            parent
                .parent()
                .filter(|p| p.kind() == "redirected_statement")
                .and_then(|p| p.child_by_field_name("body")),
            src,
        ),
        "variable_assignment" => {
            parent.child_by_field_name("value") == Some(value)
                && parent.child_by_field_name("name").is_some_and(|n| {
                    let name = src.text(n);
                    bound.contains(&name) || names_sql(&name)
                })
        }
        _ => false,
    }
}

struct Walk<'a, 't> {
    src: &'a Source16,
    src_lines: Vec<&'a str>,
    out: Collector,
    heads: HashMap<usize, Head>,
    unparsed: Vec<UnparsedHead<'t>>,
    unparsed_ids: Vec<usize>,
    head_names: HashSet<usize>,
    builtins: HashSet<&'static str>,
    /// The variables expanded bare as an argument of a database's client.
    sql_bound: HashSet<String>,
    /// The lines a `language=` comment marks, each with whether it marks SQL.
    language_marked: HashMap<u32, bool>,
}

impl<'t> Walk<'_, 't> {
    fn function(&mut self, name: &str, start_line: u32, node: Node<'t>) -> usize {
        let symbol = ExtractedSymbol {
            kind: labels::FUNCTION.to_string(),
            qualified_name: name.to_string(),
            signature: format!("{name}()"),
            doc: doc_of(node, self.src),
            start_line,
            end_line: row_line(node.end_position().row),
            body_hash: normalized_hash(node, self.src),
            exported: 1,
            parent: Some(0),
            ..Default::default()
        };
        self.out.symbol(symbol, None)
    }

    /// Makes, in the file's order, each function whose body tree-sitter cannot read and whose head
    /// starts at or before `index`: from its head alone, its node spanning the lines the head's rule gives.
    fn make_unparsed_up_to(&mut self, index: usize) {
        while self.unparsed_ids.len() < self.unparsed.len()
            && start(self.unparsed[self.unparsed_ids.len()].first) <= index
        {
            let h = &self.unparsed[self.unparsed_ids.len()];
            let first_row = h.first.start_position().row;
            let to = (h.end_row + 1).min(self.src_lines.len());
            let body = self.src_lines[first_row.min(to)..to].join("\n");
            let symbol = ExtractedSymbol {
                kind: labels::FUNCTION.to_string(),
                qualified_name: h.name.clone(),
                signature: format!("{}()", h.name),
                doc: doc_of(h.first, self.src),
                start_line: row_line(first_row),
                end_line: row_line(h.end_row),
                body_hash: md5_hex(&one_line(&body)),
                exported: 1,
                parent: Some(0),
                ..Default::default()
            };
            let id = self.out.symbol(symbol, None);
            self.unparsed_ids.push(id);
        }
    }

    /// Inside an error, the unparsed function whose lines a node starts on.
    fn unparsed_at(&self, node: Node<'_>) -> Option<usize> {
        let row = node.start_position().row;
        (0..self.unparsed_ids.len())
            .rev()
            .find(|&i| self.unparsed[i].end_row >= row)
            .map(|i| self.unparsed_ids[i])
    }

    /// `base` is set while the walk is inside an error and no parsed definition: the scope there is
    /// the unparsed function at the node's line, or `base` outside every one.
    fn visit(&mut self, node: Node<'t>, outer: usize, base: Option<usize>) -> Result<(), String> {
        self.make_unparsed_up_to(start(node));
        let scope = match base {
            None => outer,
            Some(base) => self.unparsed_at(node).unwrap_or(base),
        };
        let mut inner = scope;
        let mut inner_base = if base.is_none() && node.is_error() {
            Some(scope)
        } else {
            base
        };
        let kind = node.kind();
        let head = if kind == "program" {
            None
        } else {
            self.heads.remove(&start(node))
        };
        if let Some(head) = head {
            // The body of a function whose head the repair left out: its outermost node.
            inner = self.function(&head.name, row_line(head.start.row), node);
            inner_base = None;
        }
        match kind {
            "function_definition" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let name = self.src.text(name);
                    if !name.is_empty() {
                        inner = self.function(&name, row_line(node.start_position().row), node);
                        inner_base = None;
                    }
                }
            }
            "command" => self.command(node, scope),
            "string" | "raw_string" | "heredoc_body" => {
                let value = self.string_value(node);
                let (first, last) = (
                    row_line(node.start_position().row),
                    row_line(node.end_position().row),
                );
                let marked = self.language_marked.get(&first).copied();
                if marked != Some(false) {
                    let called = marked == Some(true)
                        || goes_to_sql_command(node, self.src, &self.sql_bound);
                    sql_in_code(&value, scope, first, last, called, &mut self.out);
                }
            }
            _ => {}
        }
        for child in named(node) {
            self.visit(child, inner, inner_base)?;
        }
        Ok(())
    }

    fn command(&mut self, node: Node<'t>, scope: usize) {
        let name_node = node.child_by_field_name("name");
        let name = name_node.map(|n| self.src.text(n)).unwrap_or_default();
        let args: Vec<String> = named(node)
            .into_iter()
            .filter(|c| c.kind() != "command_name")
            .map(|c| strip_quotes(&self.src.text(c)).to_string())
            .collect();
        let first = args.first().filter(|a| !a.is_empty());
        let line = row_line(node.start_position().row);
        if name == "source" || name == "." {
            if let Some(file) = first {
                self.out.edge(scope, "sources", basename(file), line, None);
            }
        } else if !name.is_empty() && name.ends_with(".sh") {
            self.out.edge(scope, "runs", basename(&name), line, None);
        } else if (name == "bash" || name == "sh") && first.is_some_and(|a| a.ends_with(".sh")) {
            let file = first.expect("checked above");
            self.out.edge(scope, "runs", basename(file), line, None);
        } else if let Some(name_node) = name_node
            && is_plain_name(&name)
            && !self.builtins.contains(name.as_str())
            && !self.head_names.contains(&start(name_node))
        {
            // Placed where the command's name is written, as every call is; an unparsed head's name is no call.
            self.out
                .edge(scope, "calls", &name, line, Some(start(name_node)));
        }
    }

    /// A string's value as SQL reads it: a double-quoted string or a here-document with each
    /// expansion as SQL_HOLE, a single-quoted string as written (`stringValue`, `spliced`).
    fn string_value(&self, node: Node<'_>) -> String {
        let (from, to) = (start(node), end(node));
        if node.kind() == "raw_string" {
            return String::from_utf16_lossy(self.src.slice(from + 1, to.saturating_sub(1)));
        }
        let quoted = usize::from(node.kind() == "string");
        let (mut at, stop) = (from + quoted, to.saturating_sub(quoted));
        let mut text: Vec<u16> = Vec::new();
        for c in named(node) {
            if start(c) < at || end(c) > stop || !EXPANSIONS.contains(&c.kind()) {
                continue;
            }
            text.extend_from_slice(self.src.slice(at, start(c)));
            text.extend(SQL_HOLE.encode_utf16());
            at = end(c);
        }
        text.extend_from_slice(self.src.slice(at, stop));
        String::from_utf16_lossy(&text)
    }
}

fn row_line(row: usize) -> u32 {
    u32::try_from(row + 1).unwrap_or(u32::MAX)
}

/// The extraction of the bash file at `rel_path` with text `src`, as `extractFile` gives it for the
/// bash module, with the SQL of its strings read by the SQL module.
pub fn extract_bash(rel_path: &str, src: &str) -> Result<Extraction, String> {
    let source = Source16::new(src);
    let mut parser = tree16::parser(&tree_sitter_bash::LANGUAGE.into(), rel_path)?;
    let repaired = parse_repaired(&mut parser, &source)
        .ok_or_else(|| format!("tree-sitter returned no tree for {rel_path}"))?;
    let root = repaired.tree.root_node();
    let unparsed = unparsed_heads(root, &source, &repaired.heads);
    let head_names = unparsed.iter().map(|h| start(h.name_token)).collect();
    let mut walk = Walk {
        src: &source,
        src_lines: src.split('\n').collect(),
        out: Collector::with_file(hash_file_row(rel_path, src)),
        heads: repaired
            .heads
            .iter()
            .map(|h| (h.body_start, h.clone()))
            .collect(),
        unparsed,
        unparsed_ids: Vec::new(),
        head_names,
        builtins: SH_BUILTINS.split(' ').collect(),
        sql_bound: sql_bound_names(root, &source),
        language_marked: language_marked_lines(src),
    };
    walk.visit(root, 0, None)?;
    walk.make_unparsed_up_to(usize::MAX);
    Ok(walk.out.finish())
}

#[cfg(test)]
mod tests {
    use super::{basename, extract_bash, strip_quotes};

    fn functions(src: &str) -> Vec<(String, u32, u32)> {
        let extraction = extract_bash("x.sh", src).expect("bash reads");
        extraction.symbols[1..]
            .iter()
            .map(|s| (s.qualified_name.clone(), s.start_line, s.end_line))
            .collect()
    }

    fn edges(src: &str) -> Vec<(usize, String, String, Option<usize>)> {
        let extraction = extract_bash("x.sh", src).expect("bash reads");
        extraction
            .edges
            .iter()
            .map(|e| (e.src, e.kind.clone(), e.dst_name.clone(), e.pos))
            .collect()
    }

    #[test]
    fn functions_in_every_form_are_held_by_the_file() {
        let src = "# Says hi.\ngreet() { echo hi; }\nfunction plain { call_me; }\nouter() {\n  inner() { :; }\n}\n";
        assert_eq!(
            functions(src),
            vec![
                ("greet".to_string(), 2, 2),
                ("plain".to_string(), 3, 3),
                ("outer".to_string(), 4, 6),
                ("inner".to_string(), 5, 5)
            ]
        );
        let extraction = extract_bash("x.sh", src).expect("bash reads");
        assert_eq!(extraction.symbols[1].doc, "Says hi.");
        assert!(extraction.symbols[1..].iter().all(|s| s.parent == Some(0)));
    }

    #[test]
    fn a_body_the_grammar_does_not_take_is_repaired() {
        let src = "each() for x in 1; do list_call; done\ntail_call\n";
        assert_eq!(functions(src), vec![("each".to_string(), 1, 1)]);
        assert_eq!(
            edges(src),
            vec![
                (1, "calls".to_string(), "list_call".to_string(), Some(22)),
                (0, "calls".to_string(), "tail_call".to_string(), Some(38))
            ]
        );
    }

    #[test]
    fn sources_runs_and_calls_are_told_apart() {
        let src = "source ./lib/a.sh\n./run.sh\nbash 'x/b.sh'\necho hi\nmy-tool\n";
        assert_eq!(
            edges(src),
            vec![
                (0, "sources".to_string(), "a.sh".to_string(), None),
                (0, "runs".to_string(), "run.sh".to_string(), None),
                (0, "runs".to_string(), "b.sh".to_string(), None),
                (0, "calls".to_string(), "my-tool".to_string(), Some(49))
            ]
        );
    }

    #[test]
    fn positions_count_utf16_code_units() {
        let edges = edges("echo '😀é'; later_call\n");
        assert_eq!(edges[0].3, Some(12));
    }

    #[test]
    fn the_sql_in_a_string_is_read_from_the_function_that_holds_it() {
        let src = "seed() {\n  sqlite3 x.db \"insert into moves (id) values ($1)\"\n}\n";
        let extraction = extract_bash("db.sh", src).expect("bash reads");
        let data: Vec<_> = extraction
            .edges
            .iter()
            .filter(|e| e.data.is_some())
            .map(|e| (e.src, e.kind.as_str(), e.dst_name.as_str(), e.line))
            .collect();
        assert_eq!(data, vec![(1, "writes_data", "moves", 2)]);
        let label = extract_bash("db.sh", "echo 'Delete row'\n").expect("bash reads");
        assert!(label.edges.is_empty());
    }

    #[test]
    fn quotes_and_basenames_read_as_javascript_does() {
        assert_eq!(strip_quotes("\"a\""), "a");
        assert_eq!(strip_quotes("\""), "");
        assert_eq!(basename("a/b.sh"), "b.sh");
        assert_eq!(basename("a/"), "a");
        assert_eq!(basename("/"), "");
    }
}
