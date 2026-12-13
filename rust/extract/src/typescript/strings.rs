//! A string's value as the TypeScript and JavaScript rules read it (src/languages/typescript/rules.ts):
//! its pieces for the SQL it may hold, the file's constants of a string that fill its holes, and
//! a function's declared parameters as `params_json` holds them.
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use serde::Serialize;
use tree_sitter::Node;

use super::{field, is_plus, local_binding, named, text};
use crate::js::{clip, one_line};
use crate::sql::{SQL_HOLE, StringPiece};
use crate::tree16::{Source16, start_point};

/// How many constants deep a string's value follows a constant inside a constant (`CONSTANT_DEPTH_MAX`).
const CONSTANT_DEPTH_MAX: usize = 8;

/// How long a value built from constants may grow, in UTF-16 code units (`CONSTANT_LENGTH_MAX`).
pub const CONSTANT_LENGTH_MAX: usize = 64 * 1024;

/// The longest a parameter's name, and its type or default, is kept (`PARAM_NAME_MAX`, `PARAM_TEXT_MAX`).
const PARAM_NAME_MAX: usize = 80;
const PARAM_TEXT_MAX: usize = 120;

/// The length of a text in UTF-16 code units, as JavaScript counts it.
pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The character a JavaScript escape sequence stands for (ECMAScript, "String Literals"): `unescaped`.
pub fn unescaped(sequence: &str) -> String {
    let body = sequence.get(1..).unwrap_or("");
    let hex = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_hexdigit());
    let code = |digits: &str| u32::from_str_radix(digits, 16).ok();
    let one = |unit: Option<u32>| {
        unit.and_then(char::from_u32)
            .map_or_else(|| '\u{FFFD}'.to_string(), |c| c.to_string())
    };
    if (body.len() == 3 && body.starts_with('x') && hex(&body[1..]))
        || (body.len() == 5 && body.starts_with('u') && hex(&body[1..]))
    {
        return one(code(&body[1..]));
    }
    if let Some(point) = body
        .strip_prefix("u{")
        .and_then(|rest| rest.strip_suffix('}'))
        .filter(|p| hex(p))
    {
        return one(code(point));
    }
    match body {
        "\n" | "\r\n" | "\u{2028}" | "\u{2029}" => String::new(),
        "n" => "\n".to_string(),
        "t" => "\t".to_string(),
        "r" => "\r".to_string(),
        "b" => "\u{8}".to_string(),
        "f" => "\u{C}".to_string(),
        "v" => "\u{B}".to_string(),
        "0" => "\0".to_string(),
        _ => body.to_string(),
    }
}

/// What an interpolated name or a `+` operand that is a name is filled in with, else `None` for a hole (`Fill`).
pub type Fill<'f, 't> = dyn FnMut(Node<'t>) -> Option<String> + 'f;

/// The pieces as `stringPieces` builds them.
struct Pieces<'a> {
    src: &'a Source16,
    pieces: Vec<StringPiece>,
    length: usize,
    too_long: bool,
}

impl Pieces<'_> {
    fn push(&mut self, written: String, filled: String, row: usize) {
        if written.is_empty() {
            return;
        }
        self.length += len16(&filled);
        self.pieces.push(StringPiece {
            written,
            filled,
            row: u32::try_from(row).unwrap_or(u32::MAX),
        });
    }

    fn literal(&mut self, text: String, row: usize) {
        self.push(text.clone(), text, row);
    }

    fn filled<'t>(
        &mut self,
        operand: Option<Node<'t>>,
        at: Node<'t>,
        fill: &mut Fill<'_, 't>,
    ) -> bool {
        let value = match operand {
            Some(o) if o.kind() == "identifier" && !self.too_long => fill(o),
            _ => None,
        };
        self.too_long |= value
            .as_ref()
            .is_some_and(|v| self.length + len16(v) > CONSTANT_LENGTH_MAX);
        let read = value.is_some();
        let filled = value
            .filter(|_| !self.too_long)
            .unwrap_or_else(|| SQL_HOLE.to_string());
        self.push(SQL_HOLE.to_string(), filled, start_point(at).row);
        read
    }

    fn walk<'t>(&mut self, n: Node<'t>, fill: &mut Fill<'_, 't>) -> bool {
        if n.kind() == "string" || n.kind() == "template_string" {
            for c in named(n) {
                match c.kind() {
                    "escape_sequence" => {
                        self.literal(unescaped(&text(self.src, c)), start_point(c).row)
                    }
                    "template_substitution" => {
                        self.filled(c.named_child(0), c, fill);
                    }
                    _ => {
                        let row = start_point(c).row;
                        for (i, line) in text(self.src, c).split_inclusive('\n').enumerate() {
                            self.literal(line.to_string(), row + i);
                        }
                    }
                }
            }
            return true;
        }
        if !is_plus(Some(n)) {
            return false;
        }
        let (mark, before) = (self.pieces.len(), self.length);
        let mut read = false;
        for operand in [field(n, "left"), field(n, "right")] {
            let literal = operand.is_some_and(|o| self.walk(o, fill));
            read = (literal || self.filled(operand, operand.unwrap_or(n), fill)) || read;
        }
        if !read {
            self.pieces.truncate(mark);
            self.length = before;
        }
        read
    }
}

/// A string's value as SQL reads it, in pieces (`stringPieces`): each escape as what it stands
/// for, each interpolated value SQL_HOLE or what `fill` gives it, joined across `+`. `None` when no
/// part is a string literal, or when a value would make the filled text pass CONSTANT_LENGTH_MAX.
pub fn string_pieces<'t>(
    node: Node<'t>,
    src: &Source16,
    fill: &mut Fill<'_, 't>,
) -> Option<Vec<StringPiece>> {
    let mut p = Pieces {
        src,
        pieces: Vec::new(),
        length: 0,
        too_long: false,
    };
    (p.walk(node, fill) && !p.too_long).then_some(p.pieces)
}

/// Every interpolated value a hole (`HOLES`).
pub fn holes<'t>(_: Node<'t>) -> Option<String> {
    None
}

/// A string's value with each interpolated value SQL_HOLE (`stringValue`).
pub fn string_value(node: Node<'_>, src: &Source16) -> Option<String> {
    string_pieces(node, src, &mut holes)
        .map(|pieces| pieces.iter().map(|p| p.written.as_str()).collect())
}

/// The file's constants as a Fill (`constantValues`): a name no nearer scope binds that names a
/// same-file constant of a string is that constant's value, read by the same rule, built once.
pub struct Constants<'t, 's> {
    pub src: &'s Source16,
    pub of_file: HashMap<String, Node<'t>>,
    values: RefCell<HashMap<usize, Option<(String, usize)>>>,
    building: RefCell<HashSet<usize>>,
}

impl<'t, 's> Constants<'t, 's> {
    pub fn new(src: &'s Source16, of_file: HashMap<String, Node<'t>>) -> Self {
        Self {
            src,
            of_file,
            values: RefCell::default(),
            building: RefCell::default(),
        }
    }

    /// The constant a name read at `identifier` proves it holds (`constantOf`).
    fn constant_of(&self, identifier: Node<'t>) -> Option<Node<'t>> {
        let name = text(self.src, identifier);
        if local_binding(identifier, &name, self.src).is_some() {
            return None;
        }
        self.of_file.get(&name).copied()
    }

    fn value_of(&self, identifier: Node<'t>) -> Option<(String, usize)> {
        let node = self.constant_of(identifier)?;
        if self.building.borrow().contains(&node.id()) {
            return None;
        }
        if let Some(known) = self.values.borrow().get(&node.id()) {
            return known.clone();
        }
        self.building.borrow_mut().insert(node.id());
        let mut depth = 1;
        let pieces = string_pieces(node, self.src, &mut |inner| {
            let (text, d) = self.value_of(inner)?;
            if d >= CONSTANT_DEPTH_MAX {
                return None;
            }
            depth = depth.max(d + 1);
            Some(text)
        });
        self.building.borrow_mut().remove(&node.id());
        let text: Option<String> = pieces.map(|p| p.iter().map(|p| p.filled.as_str()).collect());
        let value = text
            .filter(|t| len16(t) <= CONSTANT_LENGTH_MAX)
            .map(|t| (t, depth));
        self.values.borrow_mut().insert(node.id(), value.clone());
        value
    }

    /// The value a name is filled in with, else `None` for a hole.
    pub fn fill(&self, identifier: Node<'t>) -> Option<String> {
        self.value_of(identifier).map(|(text, _)| text)
    }
}

/// One declared parameter (`ParamInfo`), its keys in the TypeScript object's order.
#[derive(Serialize)]
struct ParamInfo {
    name: String,
    #[serde(rename = "type")]
    written_type: Option<String>,
    optional: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    default: Option<String>,
}

/// A function's declared parameters and return type (`FunctionParams`).
#[derive(Serialize)]
struct FunctionParams {
    params: Vec<ParamInfo>,
    returns: Option<String>,
}

/// A type annotation's text without its leading colon, on one line (`annotationText`).
fn annotation_text(annotation: Option<Node<'_>>, src: &Source16) -> Option<String> {
    let written = text(src, annotation?);
    let lead = written.trim_start_matches(crate::js::is_space);
    let bare = lead.strip_prefix(':').unwrap_or(&written);
    Some(clip(&one_line(bare), PARAM_TEXT_MAX))
}

fn param_info(
    name: Node<'_>,
    written_type: Option<Node<'_>>,
    question_mark: bool,
    value: Option<Node<'_>>,
    src: &Source16,
) -> ParamInfo {
    ParamInfo {
        name: clip(&one_line(&text(src, name)), PARAM_NAME_MAX),
        written_type: annotation_text(written_type, src),
        optional: question_mark || value.is_some(),
        default: value.map(|v| clip(&one_line(&text(src, v)), PARAM_TEXT_MAX)),
    }
}

/// One entry of a formal_parameters list; a `this` parameter and a comment give `None` (`paramOf`).
fn param_of(node: Node<'_>, src: &Source16) -> Option<ParamInfo> {
    match node.kind() {
        "required_parameter" | "optional_parameter" => {
            let pattern = field(node, "pattern").filter(|p| p.kind() != "this")?;
            Some(param_info(
                pattern,
                field(node, "type"),
                node.kind() == "optional_parameter",
                field(node, "value"),
                src,
            ))
        }
        "assignment_pattern" => {
            let left = field(node, "left")?;
            Some(param_info(left, None, false, field(node, "right"), src))
        }
        "comment" => None,
        _ => Some(param_info(node, None, false, None, src)),
    }
}

/// The declared parameters and return type of a function-like node as JSON text (`functionParams`).
pub fn params_json(function: Node<'_>, src: &Source16) -> String {
    let nodes = match (field(function, "parameter"), field(function, "parameters")) {
        (Some(single), _) => vec![single],
        (None, Some(list)) => named(list),
        (None, None) => Vec::new(),
    };
    let params = FunctionParams {
        params: nodes.into_iter().filter_map(|n| param_of(n, src)).collect(),
        returns: annotation_text(field(function, "return_type"), src),
    };
    serde_json::to_string(&params).expect("parameters hold only strings and booleans")
}

#[cfg(test)]
mod tests {
    use super::unescaped;

    #[test]
    fn an_escape_is_what_it_stands_for() {
        assert_eq!(unescaped("\\n"), "\n");
        assert_eq!(unescaped("\\x41"), "A");
        assert_eq!(unescaped("\\u00e9"), "é");
        assert_eq!(unescaped("\\u{1F600}"), "😀");
        assert_eq!(unescaped("\\\n"), "");
        assert_eq!(unescaped("\\'"), "'");
    }
}
