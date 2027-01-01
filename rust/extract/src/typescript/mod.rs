//! TypeScript, TSX and JavaScript, read through tree-sitter-typescript and tree-sitter-javascript
//! (trustmybot/tmb#157). Which definitions each file holds, the container of each, and the calls,
//! imports and value references each makes, in one walk of the tree; the SQL in its strings; the
//! keys it reads of a JSON file it imports. A TypeScript or TSX file is parsed through the repair
//! of repair.ts.
mod data_members;
mod exports;
mod field_uses;
mod files;
mod function_values;
pub mod globals;
mod load;
mod module_reads;
mod passed_sql;
pub mod paths;
mod repair;
mod scope;
mod selectors;
mod strings;
mod type_uses;

use std::collections::{HashMap, HashSet};

use tree_sitter::{Language, Node};

use crate::collector::Collector;
use crate::contract::{
    EdgeChange, ExternalLookup, ExtractedEdge, ExtractedExport, ExtractedSymbol, Extraction,
    HeldDefault, LOADED, LOADED_VARIABLE, PathConstant, RE_EXPORT, RUNS, SELECTOR_USE,
    UNBOUND_IMPORT, UNKNOWN_PATH, UnfinishedPath, WHOLE_MODULE, labels,
};
use crate::js::{DOC_MAX, clip, is_space, one_line};
use crate::kit::{member_hint, slash_file_row};
use crate::settings::keys::setting_name;
use crate::sql::{
    SQL_ARGUMENT_NAMES, SQL_HOLE, StringPiece, language_marked_lines, names_sql, pieces_hold_token,
    sql_in_filled_code, starts_like_statement,
};
use crate::tree16::{
    self, COMMENT_TYPES, Source16, ancestors, children, descendants_of_type, doc_of, end,
    end_point, normalized_hash, signature_of, start, start_point,
};
use data_members::{DataMembers, interface_bases};
use field_uses::{FieldTypes, FieldUse, NamespaceFields, may_use_field};
use files::FilesUsed;
use function_values::FunctionValues;
use load::{Loads, Taken, UNKNOWN_TEXT_MAX};
pub(crate) use scope::local_binding;
use scope::{
    Local, Member, ModuleBindings, Receiver, ReceiverTypes, file_var, loop_var_of_file, member_of,
    pattern_names, this_class,
};
use strings::{Constants, holes, params_json, string_pieces, string_value};
use type_uses::{TypeUse, in_heritage, is_type_use};

/// The languages this module reads, as their TypeScript modules name them.
pub const LANGUAGES: [&str; 3] = ["typescript", "tsx", "javascript"];

/// The nodes that are one function when they have a body (`FUNCTION_NODES`).
const FUNCTION_NODES: &[&str] = &[
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "function",
    "generator_function",
    "arrow_function",
    "method_definition",
];
/// A member that declares a method, a constructor or an accessor with no body (`METHOD_SIGNATURES`).
const METHOD_SIGNATURES: &[&str] = &["method_signature", "abstract_method_signature"];
/// Expressions that wrap a value without changing which value it is (`VALUE_WRAPPERS`).
const VALUE_WRAPPERS: &[&str] = &[
    "parenthesized_expression",
    "as_expression",
    "satisfies_expression",
    "non_null_expression",
    "type_assertion",
];
const CLASS_DECLARATIONS: &[&str] = &["class_declaration", "abstract_class_declaration"];
/// Declarations that name a type and are no class (`TYPE_DECLARATIONS`).
const TYPE_DECLARATIONS: &[&str] = &[
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "internal_module",
    "module",
];
/// The values that make a const a function by its value (`FUNCTION_VALUES`).
const FUNCTION_VALUES: &[&str] = &["arrow_function", "function_expression", "function"];
/// The declarations whose name a file binds (`DECLARATIONS`).
const DECLARATIONS: &[&str] = &[
    "function_declaration",
    "generator_function_declaration",
    "function_signature",
    "class_declaration",
    "abstract_class_declaration",
    "enum_declaration",
    "internal_module",
    "module",
    "import_alias",
];
/// Prefix operators a call with type arguments is misread inside (`PREFIX_OPERATORS`).
const PREFIX_OPERATORS: &[&str] = &["await_expression", "unary_expression"];
/// The grammar's expressions that write a value, then a type after their keyword (`TYPE_AFTER`).
const TYPE_AFTER: &[&str] = &["as_expression", "satisfies_expression"];
/// The expressions that go one link down a chain (`CHAIN_LINKS`).
const CHAIN_LINKS: &[&str] = &["member_expression", "subscript_expression"];
/// The edge of a name or a member read as a value, not called.
const VALUE_REFERENCE: &str = "references";
/// The may edge rules a holder's default is read by, named as src/languages/typescript/rules names them.
const PARAMETER_RULE: &str = "parameter";
const MEMBER_RULE: &str = "member";
const UNNAMED_LABEL_MAX: usize = 80;
const DATA_SIGNATURE_TEXT: usize = 140;
const SIGNATURE_MAX: usize = 200;
/// The longest a call's text is kept as its name when its callee is no name (`CALLEE_TEXT_MAX`).
const CALLEE_TEXT_MAX: usize = 80;

/// A node's child under `name` (`childForFieldName`).
fn field<'t>(node: Node<'t>, name: &str) -> Option<Node<'t>> {
    node.child_by_field_name(name)
}

/// A node's named children (`named` in kit.ts).
fn named(node: Node<'_>) -> Vec<Node<'_>> {
    tree16::named(node)
}

/// A node's text.
fn text(src: &Source16, node: Node<'_>) -> String {
    src.text(node)
}

/// Whether a node is the field `name` of `parent` (`isField`).
fn is_field(parent: Node<'_>, name: &str, node: Node<'_>) -> bool {
    field(parent, name).is_some_and(|f| f.id() == node.id())
}

fn kind_in(node: Option<Node<'_>>, kinds: &[&str]) -> bool {
    node.is_some_and(|n| kinds.contains(&n.kind()))
}

/// Whether a node is a `+` (`isPlus`).
fn is_plus(node: Option<Node<'_>>) -> bool {
    node.is_some_and(|n| {
        n.kind() == "binary_expression" && field(n, "operator").is_some_and(|o| o.kind() == "+")
    })
}

/// The names a TypeScript or JavaScript database entry point is called by, whatever its receiver
/// (`TS_SQL_CALLS`): node-postgres, mysql, SQLite drivers, Knex, Prisma's raw queries and
/// postgres.js. A string handed to one as its first argument, or as the value of a key of
/// SQL_ARGUMENT_NAMES in an object that is its first argument, is SQL in any letter case.
const TS_SQL_CALLS: [&str; 14] = [
    "query",
    "execute",
    "exec",
    "raw",
    "prepare",
    "run",
    "all",
    "get",
    "each",
    "$queryRaw",
    "$executeRaw",
    "$queryRawUnsafe",
    "$executeRawUnsafe",
    "unsafe",
];

/// The tags whose template is SQL (`SQL_TAGS`), alone or as the last part of a member
/// expression: `sql` and `SQL`, as `Prisma.sql`, and Prisma's raw queries, as
/// ``prisma.$queryRaw`SELECT 1` ``. Other names of TS_SQL_CALLS, as `query`, are not tags.
const SQL_TAGS: [&str; 6] = [
    "sql",
    "SQL",
    "$queryRaw",
    "$executeRaw",
    "$queryRawUnsafe",
    "$executeRawUnsafe",
];

/// The name a call calls: a plain name, or a member's property.
fn called_name(call: Node<'_>, src: &Source16) -> Option<String> {
    let function = field(call, "function")?;
    match function.kind() {
        "identifier" => Some(text(src, function)),
        "member_expression" => field(function, "property").map(|p| text(src, p)),
        _ => None,
    }
}

/// The arguments of a database call that hand it its SQL: its first argument, and in an object
/// that is its first argument, each value of a key of SQL_ARGUMENT_NAMES. A tagged template is
/// its own SQL only when its tag is one of SQL_TAGS, so query`Delete from cart` is not.
fn sql_arguments<'t>(call: Node<'t>, src: &Source16) -> Vec<Node<'t>> {
    if call.kind() != "call_expression" {
        return Vec::new();
    }
    let Some(name) = called_name(call, src) else {
        return Vec::new();
    };
    let Some(arguments) = field(call, "arguments") else {
        return Vec::new();
    };
    if arguments.kind() == "template_string" {
        return if SQL_TAGS.contains(&name.as_str()) {
            vec![arguments]
        } else {
            Vec::new()
        };
    }
    if !TS_SQL_CALLS.contains(&name.as_str()) {
        return Vec::new();
    }
    let Some(first) = named(arguments).into_iter().find(|a| a.kind() != "comment") else {
        return Vec::new();
    };
    if first.kind() != "object" {
        return vec![first];
    }
    named(first)
        .into_iter()
        .filter(|pair| pair.kind() == "pair")
        .filter(|pair| {
            field(*pair, "key").is_some_and(|k| {
                let key = text(src, k);
                SQL_ARGUMENT_NAMES.contains(&key.trim_matches(['"', '\'', '`']))
            })
        })
        .filter_map(|pair| field(pair, "value"))
        .collect()
}

/// The names of the file handed bare to a database call as its SQL (`sqlBoundNames`), directly or
/// as the variable of a `for … of` loop over the name, as `MIGRATIONS` in
/// `for (const statement of MIGRATIONS) db.run(statement)`.
fn sql_bound_names(root: Node<'_>, src: &Source16) -> HashSet<String> {
    let mut bound: HashSet<String> = descendants_of_type(root, &["call_expression"])
        .into_iter()
        .flat_map(|call| sql_arguments(call, src))
        .filter(|a| a.kind() == "identifier")
        .map(|a| text(src, a))
        .collect();
    let looped: Vec<String> = descendants_of_type(root, &["for_in_statement"])
        .into_iter()
        .filter(|f| loops_bound_name(*f, src, &bound))
        .filter_map(|f| field(f, "right"))
        .filter(|over| over.kind() == "identifier")
        .map(|over| text(src, over))
        .collect();
    bound.extend(looped);
    bound
}

/// Whether a `for … of` loop's variable is a plain name of `bound`.
fn loops_bound_name(for_loop: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    field(for_loop, "operator").is_some_and(|o| o.kind() == "of")
        && field(for_loop, "left")
            .is_some_and(|v| v.kind() == "identifier" && bound.contains(&text(src, v)))
}

/// The expression a string of code is the value of: the string itself, or the parentheses or type
/// assertion around it, or the `+` it is part of.
fn string_expression(node: Node<'_>) -> Node<'_> {
    let mut at = node;
    while let Some(parent) = at.parent().filter(|p| {
        matches!(
            p.kind(),
            "parenthesized_expression" | "as_expression" | "satisfies_expression"
        ) || is_plus(Some(*p))
    }) {
        at = parent;
    }
    at
}

/// The name a target or key gives a value: a plain name, a property's own name, a subscript's key
/// written as a string, or an object's key, without its quotes.
fn given_name(target: Node<'_>, src: &Source16) -> Option<String> {
    let own = match target.kind() {
        "member_expression" => field(target, "property")?,
        "subscript_expression" => field(target, "index").filter(|i| i.kind() == "string")?,
        _ => target,
    };
    Some(text(src, own).trim_matches(['"', '\'', '`']).to_string())
}

/// Whether a string of code is SQL by where it goes (`sqlCallSite`), rules 1, 2 and 4 of "SQL in
/// strings" in src/languages/sql/README.md: an argument that hands a database call its SQL, or a
/// template tagged as SQL; the value given to a plain name of `bound`, itself or as an element of
/// an array, or an element of an array a `for … of` loop over a name of `bound` runs over; or the
/// value given to a name that says SQL (`names_sql`): a variable, property or subscript key it is
/// assigned to, an object's key, or the first argument of a call so named.
fn goes_to_sql_call(node: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    let value = string_expression(node);
    let Some(parent) = value.parent() else {
        return false;
    };
    if parent.kind() == "array" {
        return element_bound_to_sql(parent, src, bound);
    }
    let (name, given) = match parent.kind() {
        "variable_declarator" => (field(parent, "name"), field(parent, "value")),
        "assignment_expression" => (field(parent, "left"), field(parent, "right")),
        "pair" => (field(parent, "key"), field(parent, "value")),
        _ => (None, None),
    };
    if let Some(name) = name.filter(|_| given == Some(value)) {
        let bound_name = parent.kind() != "pair"
            && name.kind() == "identifier"
            && bound.contains(&text(src, name));
        return bound_name
            || given_name(name, src).is_some_and(|n| names_sql(&n))
            || (parent.kind() == "pair" && in_sql_argument(parent, src));
    }
    let call = match parent.kind() {
        "call_expression" => Some(parent),
        "arguments" => parent.parent(),
        _ => None,
    };
    call.is_some_and(|c| {
        sql_arguments(c, src).contains(&value)
            || (parent.kind() == "arguments"
                && called_name(c, src).is_some_and(|n| names_sql(&n))
                && named(parent).into_iter().find(|a| a.kind() != "comment") == Some(value))
    })
}

/// Whether a key and value of an object hand a database call its SQL, the object being the call's
/// first argument (`sql_arguments`).
fn in_sql_argument(pair: Node<'_>, src: &Source16) -> bool {
    pair.parent()
        .and_then(|object| object.parent())
        .and_then(|arguments| arguments.parent())
        .is_some_and(|call| {
            field(pair, "value").is_some_and(|v| sql_arguments(call, src).contains(&v))
        })
}

/// Whether an array holds SQL in each element (rule 2): it is given to a plain name of `bound`, or
/// a `for … of` loop whose variable is a plain name of `bound` runs over it.
fn element_bound_to_sql(array: Node<'_>, src: &Source16, bound: &HashSet<String>) -> bool {
    let array = string_expression(array);
    let Some(parent) = array.parent() else {
        return false;
    };
    let (name, given) = match parent.kind() {
        "variable_declarator" => (field(parent, "name"), field(parent, "value")),
        "assignment_expression" => (field(parent, "left"), field(parent, "right")),
        "for_in_statement" if loops_bound_name(parent, src, bound) => {
            return field(parent, "right") == Some(array);
        }
        _ => return false,
    };
    given == Some(array)
        && name.is_some_and(|n| n.kind() == "identifier" && bound.contains(&text(src, n)))
}

/// The key of the symbol of the function that starts at `at`.
fn function_key(at: usize) -> String {
    format!("fn\u{0}{at}")
}

/// A node's row, counted from 1.
fn line(node: Node<'_>) -> u32 {
    tree16::start_line(node)
}

fn end_line(node: Node<'_>) -> u32 {
    u32::try_from(end_point(node).row + 1).unwrap_or(u32::MAX)
}

/// `text.slice(1, -1)` in UTF-16 code units.
fn inner_text(src: &Source16, node: Node<'_>) -> String {
    let (from, to) = (start(node), end(node));
    if to - from < 2 {
        return String::new();
    }
    String::from_utf16_lossy(src.slice(from + 1, to - 1))
}

/// A string literal's text inside its quotes, or a template's with no substitution (`literalText`).
fn literal_text(src: &Source16, node: Node<'_>) -> Option<String> {
    let plain = node.kind() == "string"
        || (node.kind() == "template_string"
            && !named(node)
                .iter()
                .any(|c| c.kind() == "template_substitution"));
    plain.then(|| inner_text(src, node))
}

/// A key's name: an identifier, a string literal, or a computed `["literal"]`; else its text (`keyText`).
fn key_text(src: &Source16, key: Node<'_>) -> String {
    if key.kind() == "property_identifier" {
        return text(src, key);
    }
    let inner = if key.kind() == "computed_property_name" {
        key.named_child(0)
    } else {
        Some(key)
    };
    inner
        .and_then(|i| literal_text(src, i))
        .unwrap_or_else(|| one_line(&text(src, key)))
}

/// A value through the wrappers around it (`unwrapped`).
fn unwrapped(node: Option<Node<'_>>) -> Option<Node<'_>> {
    let mut value = node;
    while let Some(v) = value.filter(|v| VALUE_WRAPPERS.contains(&v.kind())) {
        value = v.named_child(0);
    }
    value
}

/// The named sibling before `node`, past comments.
fn prev_past_comments(node: Node<'_>) -> Option<Node<'_>> {
    let mut s = node.prev_named_sibling();
    while let Some(c) = s.filter(|c| c.kind() == "comment") {
        s = c.prev_named_sibling();
    }
    s
}

/// The `export` alone on its line that the declaration `decl` joins, which tree-sitter reads as an
/// expression statement of its own (trustmybot/code-graph#9). The TypeScript compiler joins it to
/// the declaration below, which is then exported and starts at the `export` line. A `;` after the
/// `export` would be part of the statement's text, so an `export` that ends there is never joined.
fn lone_export<'t>(src: &Source16, decl: Node<'t>) -> Option<Node<'t>> {
    prev_past_comments(decl)
        .filter(|p| p.kind() == "expression_statement" && text(src, *p) == "export")
}

/// Whether the declaration `node` is written as its file's default export.
fn is_default_export(node: Node<'_>) -> bool {
    node.parent().is_some_and(|p| {
        p.kind() == "export_statement" && children(p).iter().any(|c| c.kind() == DEFAULT)
    })
}

/// Whether `m` is a field written as the word `static` and nothing else.
fn lone_static(src: &Source16, m: Node<'_>) -> bool {
    (m.kind() == "public_field_definition" || m.kind() == "field_definition")
        && end(m) - start(m) == "static".len()
        && text(src, m) == "static"
}

/// The members of a class `body` that are `static` alone on their line, a modifier of the member
/// below them that tree-sitter reads as a field named `static` (trustmybot/code-graph#9), by node.
/// The TypeScript compiler joins a lone `static` to the next member, unless a `;` or the class's `}`
/// comes first, or this `static` is itself the name a lone `static` above it joins:
/// `static\nstatic\nq` is a static field named `static`, then a field `q`. Every other modifier ends
/// at the newline. One walk of the body, so a long run of them takes time in line with its length.
fn static_modifiers(src: &Source16, body: Node<'_>) -> HashSet<usize> {
    let mut modifiers = HashSet::new();
    let mut members = children(body)
        .into_iter()
        .filter(|c| c.kind() != "comment")
        .peekable();
    // Whether the member above is a modifier, so that this one is what it joins.
    let mut joined = false;
    while let Some(m) = members.next() {
        joined = !joined && lone_static(src, m) && members.peek().is_some_and(|n| n.is_named());
        if joined {
            modifiers.insert(m.id());
        }
    }
    modifiers
}

/// Whether the class member `m` is one of its class's `static_modifiers`.
fn static_modifier(src: &Source16, m: Node<'_>) -> bool {
    lone_static(src, m)
        && m.parent()
            .is_some_and(|body| static_modifiers(src, body).contains(&m.id()))
}

/// The keyword alone on the line above `node` that the compiler joins to it: an `export` before a
/// declaration, or a `static` before a class member.
fn joined_keyword<'t>(
    src: &Source16,
    node: Node<'t>,
    is_modifier: impl Fn(Node<'t>) -> bool,
) -> Option<Node<'t>> {
    lone_export(src, node).or_else(|| prev_past_comments(node).filter(|p| is_modifier(*p)))
}

/// The line a symbol starts on: its first decorator's, else the `export` it is declared in or the
/// keyword alone on the line above it that joins it, else its own (`symbolStart`). An `export` or
/// `export default` on the line above its declaration starts it, as the compiler counts it
/// (trustmybot/code-graph#9). An `export` that tree-sitter read only by recovering from an error,
/// such as `export namespace` in JavaScript, holds more than the declaration and starts none.
fn symbol_start(src: &Source16, node: Node<'_>) -> u32 {
    symbol_start_after(src, node, |p| static_modifier(src, p))
}

/// `symbol_start`, `is_modifier` telling whether a class member is a `static_modifiers` one.
fn symbol_start_after<'t>(
    src: &Source16,
    node: Node<'t>,
    is_modifier: impl Fn(Node<'t>) -> bool,
) -> u32 {
    let node = node
        .parent()
        .filter(|p| {
            p.kind() == "export_statement"
                && !p.has_error()
                && field(*p, "declaration").is_some_and(|d| d.id() == node.id())
        })
        .unwrap_or(node);
    let mut first = joined_keyword(src, node, is_modifier).unwrap_or(node);
    let mut s = first.prev_named_sibling();
    while let Some(sib) = s.filter(|s| s.kind() == "decorator" || s.kind() == "comment") {
        if sib.kind() == "decorator" {
            first = sib;
        }
        s = sib.prev_named_sibling();
    }
    line(first)
}

/// A statement as the file declares it: the declaration inside an `export` or a `declare` (`declarationOf`).
fn declaration_of(stmt: Node<'_>) -> Node<'_> {
    if stmt.kind() == "export_statement" || stmt.kind() == "ambient_declaration" {
        field(stmt, "declaration")
            .or_else(|| stmt.named_child(0))
            .unwrap_or(stmt)
    } else {
        stmt
    }
}

/// A statement as it declares, inside each `export` and `declare` around it (`innermostDeclaration`).
fn innermost_declaration(stmt: Node<'_>) -> Node<'_> {
    let mut d = stmt;
    while d.kind() == "export_statement" || d.kind() == "ambient_declaration" {
        match field(d, "declaration").or_else(|| d.named_child(0)) {
            Some(inner) => d = inner,
            None => break,
        }
    }
    d
}

/// The statement a declaration is, with each `export` and `declare` around it (`outermostStatement`).
fn outermost_statement(decl: Node<'_>) -> Node<'_> {
    let mut s = decl;
    while let Some(p) = s
        .parent()
        .filter(|p| p.kind() == "export_statement" || p.kind() == "ambient_declaration")
    {
        s = p;
    }
    s
}

/// The id of the scope a declaration is written in.
fn declaring_scope(decl: Node<'_>) -> usize {
    outermost_statement(decl).parent().map_or(0, scope_id)
}

/// What the declarations of a type named `name` in one scope share, and no other type of the file: they
/// are one type. The blocks of a namespace written more than once are one scope for the types it
/// exports, and so are those of `declare global`.
fn type_place(src: &Source16, decl: Node<'_>, name: &str) -> String {
    format!("type\u{0}{}\u{0}{name}", scope_path(src, decl))
}

/// The scope a declaration is written in, as `type_place` tells it from others: the namespaces around
/// it by name, up to the file, whose own path is empty, or to another block.
fn scope_path(src: &Source16, decl: Node<'_>) -> String {
    let mut statement = outermost_statement(decl);
    // A namespace with no `export` before it is read as an expression.
    if let Some(up) = statement
        .parent()
        .filter(|up| up.kind() == "expression_statement")
    {
        statement = up;
    }
    let Some(scope) = statement.parent() else {
        return String::new();
    };
    let shared = || {
        decl.parent()
            .is_some_and(|p| p.kind() == "export_statement")
            || ancestors(decl).any(|a| a.kind() == "ambient_declaration")
    };
    match (scope.kind(), scope.parent()) {
        ("program", _) => String::new(),
        (_, Some(up)) if ["internal_module", "module"].contains(&up.kind()) && shared() => {
            let name = field(up, "name").map(|n| text(src, n)).unwrap_or_default();
            format!("{}\u{0}{name}", scope_path(src, up))
        }
        (_, Some(up)) if up.kind() == "ambient_declaration" => "global".to_string(),
        _ => scope_id(scope).to_string(),
    }
}

/// Each class the file declares, by its `type_place`; the first of those that share one.
fn classes_by_place<'t>(src: &Source16, root: Node<'t>) -> HashMap<String, Node<'t>> {
    let mut classes = HashMap::new();
    for class in descendants_of_type(root, CLASS_DECLARATIONS) {
        if let Some(name) = field(class, "name") {
            classes
                .entry(type_place(src, class, &text(src, name)))
                .or_insert(class);
        }
    }
    classes
}

/// Adds to `into` each of `names` it does not have.
fn add_names(into: &mut Option<Vec<String>>, names: Vec<String>) {
    for name in names {
        let into = into.get_or_insert_default();
        if !into.contains(&name) {
            into.push(name);
        }
    }
}

/// The id of a scope that holds statements. The cases of a `switch` are one scope.
fn scope_id(scope: Node<'_>) -> usize {
    match scope.kind() {
        "switch_case" | "switch_default" => scope.parent().unwrap_or(scope).id(),
        _ => scope.id(),
    }
}

/// Whether a method is a getter or a setter, by its keyword before its name; '' for neither (`accessorOf`).
fn accessor_of(m: Node<'_>) -> &'static str {
    children(m)
        .iter()
        .find_map(|c| match c.kind() {
            "get" => Some("get"),
            "set" => Some("set"),
            _ => None,
        })
        .unwrap_or("")
}

/// Whether a method is a getter whose body of members lists its setter too, both `static` or neither.
fn is_paired_getter(src: &Source16, m: Node<'_>) -> bool {
    if accessor_of(m) != "get" {
        return false;
    }
    let (Some(body), Some(key)) = (m.parent(), field(m, "name")) else {
        return false;
    };
    let name = key_text(src, key);
    named(body).into_iter().any(|other| {
        accessor_of(other) == "set"
            && is_static(other) == is_static(m)
            && field(other, "name").is_some_and(|k| key_text(src, k) == name)
    })
}

/// The name of the type that holds a body of members, when that type has a name and lists its
/// methods (`namedTypeOf`).
fn named_type_of(src: &Source16, body: Node<'_>) -> Option<String> {
    let holder = body.parent()?;
    let lists = match body.kind() {
        "class_body" => CLASS_DECLARATIONS.contains(&holder.kind()),
        "interface_body" => holder.kind() == "interface_declaration",
        _ => false,
    };
    let alias = body.kind() == "object_type"
        && holder.kind() == "type_alias_declaration"
        && is_field(holder, "value", body);
    if lists || alias {
        field(holder, "name").map(|n| text(src, n))
    } else {
        None
    }
}

/// The method a signature with no body declares, when it is a node (`bodilessMethod`): its type,
/// its name and its key.
fn bodiless_method(src: &Source16, sig: Node<'_>) -> Option<(String, String, String)> {
    let body = sig.parent()?;
    let owner = named_type_of(src, body)?;
    let own = field(sig, "name")?;
    let name = key_text(src, own);
    let accessor = accessor_of(sig);
    let same_member = |m: Node<'_>| {
        field(m, "name").is_some_and(|k| key_text(src, k) == name) && accessor_of(m) == accessor
    };
    if named(body)
        .into_iter()
        .any(|m| m.kind() == "method_definition" && same_member(m))
    {
        return None;
    }
    let holder = body.parent()?;
    if holder.kind() == "interface_declaration" {
        let scope = outermost_statement(holder).parent();
        let classes = scope.map(named).unwrap_or_default();
        let lists = |cls: Node<'_>| {
            named(field(cls, "body").unwrap_or(cls))
                .into_iter()
                .any(|m| {
                    (m.kind() == "method_definition" || METHOD_SIGNATURES.contains(&m.kind()))
                        && same_member(m)
                })
        };
        if classes.into_iter().map(innermost_declaration).any(|d| {
            CLASS_DECLARATIONS.contains(&d.kind())
                && field(d, "name").is_some_and(|n| text(src, n) == owner)
                && lists(d)
        }) {
            return None;
        }
    }
    let key = format!("signature\u{0}{}\u{0}{accessor}\u{0}{name}", start(body));
    Some((owner, name, key))
}

/// The class field a function is the value of, through the wrappers around a value (`fieldOf`).
fn field_of(function: Node<'_>) -> Option<Node<'_>> {
    let mut at = function;
    let mut p = function.parent();
    while let Some(w) = p.filter(|w| VALUE_WRAPPERS.contains(&w.kind())) {
        at = w;
        p = w.parent();
    }
    p.filter(|p| {
        (p.kind() == "public_field_definition" || p.kind() == "field_definition")
            && is_field(*p, "value", at)
    })
}

/// Whether a constructor parameter declares a field too (`isParameterProperty`).
fn is_parameter_property(src: &Source16, p: Node<'_>) -> bool {
    named(p)
        .iter()
        .any(|c| c.kind() == "accessibility_modifier" || c.kind() == "override_modifier")
        || text(src, p)
            .strip_prefix("readonly")
            .is_some_and(|rest| !rest.starts_with(crate::js::is_word))
}

/// The constructor parameters that are parameter properties, each with its name (`classFields`' second half).
fn parameter_properties<'t>(src: &Source16, m: Node<'t>) -> Vec<(Node<'t>, String)> {
    let mut out = Vec::new();
    for p in field(m, "parameters").map(named).unwrap_or_default() {
        if let Some(n) = field(p, "pattern").filter(|n| n.kind() == "identifier")
            && is_parameter_property(src, p)
        {
            out.push((p, text(src, n)));
        }
    }
    out
}

/// A member's key: its name, else its property.
fn member_key(m: Node<'_>) -> Option<Node<'_>> {
    field(m, "name").or_else(|| field(m, "property"))
}

/// Whether a member is a constructor written with a body.
fn is_constructor(src: &Source16, m: Node<'_>) -> bool {
    m.kind() == "method_definition"
        && field(m, "name").is_some_and(|k| key_text(src, k) == "constructor")
}

/// The fields a class body declares, each with its name as written (`classFields`).
fn class_fields<'t>(src: &Source16, body: Node<'t>) -> Vec<(Node<'t>, String)> {
    let mut out = Vec::new();
    let modifiers = static_modifiers(src, body);
    for m in named(body) {
        if modifiers.contains(&m.id()) {
            continue;
        }
        if m.kind() == "public_field_definition" || m.kind() == "field_definition" {
            let value = unwrapped(field(m, "value"));
            if let Some(key) = member_key(m)
                && !kind_in(value, FUNCTION_NODES)
            {
                out.push((m, key_text(src, key)));
            }
            continue;
        }
        if is_constructor(src, m) {
            out.extend(parameter_properties(src, m));
        }
    }
    out
}

/// The initial value of the field `this.x` reads: the one the class around `this` declares under
/// that name, on its objects or on the class itself as `this` is there, a constructor's parameter
/// property and its default included. None when the class has a method or an accessor of the name.
fn own_field_default<'t>(src: &Source16, member: Node<'t>) -> Option<Node<'t>> {
    let this = field(member, "object").filter(|o| o.kind() == "this")?;
    let name = text(src, field(member, "property")?);
    let cls = this_class(this)?;
    if member_of(src, cls, &name) == Some(Member::Function) {
        return None;
    }
    let body = field(cls, "body")?;
    let of_class = ancestors(this)
        .take_while(|m| m.id() != body.id())
        .last()
        .is_some_and(is_static);
    let mut fields = class_fields(src, body)
        .into_iter()
        .filter(|(f, n)| *n == name && is_static(*f) == of_class);
    match (fields.next(), fields.next()) {
        (Some((declared, _)), None) => field(declared, "value"),
        _ => None,
    }
}

/// `[...strings].sort()`: by UTF-16 code units.
fn sort_utf16(names: &mut [String]) {
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// What the `extends` clause `node` names. The JavaScript grammar writes it in the heritage itself.
fn extended(node: Node<'_>) -> Option<Node<'_>> {
    match node.kind() {
        "extends_clause" => field(node, "value"),
        "class_heritage" => node
            .named_child(0)
            .filter(|c| !matches!(c.kind(), "extends_clause" | "implements_clause")),
        _ => None,
    }
}

/// Whether a class member is declared `static`, on the class and not on its objects.
fn is_static(member: Node<'_>) -> bool {
    member.kind() == "class_static_block" || children(member).iter().any(|c| c.kind() == "static")
}

/// The names a class binds on its objects to anything but a method (`fieldsOf`).
fn fields_of(src: &Source16, cls: Node<'_>) -> Vec<String> {
    let Some(body) = field(cls, "body") else {
        return Vec::new();
    };
    // Each declared name, and whether on the class: `static open()` declares no `this.open` of an object.
    let mut places: HashSet<(String, bool)> = HashSet::new();
    let mut fields: HashSet<String> = HashSet::new();
    let modifiers = static_modifiers(src, body);
    for m in named(body)
        .into_iter()
        .filter(|m| !modifiers.contains(&m.id()))
    {
        let key = member_key(m);
        if let Some(k) = key {
            places.insert((key_text(src, k), is_static(m)));
        }
        if key.is_none() || !is_constructor(src, m) {
            continue;
        }
        fields.extend(parameter_properties(src, m).into_iter().map(|(_, n)| n));
    }
    let members = scope::members_of(src, cls).into_iter();
    fields.extend(
        members
            .filter(|(_, member)| *member == Member::Value)
            .map(|(name, _)| name),
    );
    for a in descendants_of_type(body, &["assignment_expression"]) {
        let left = field(a, "left");
        let object = left
            .filter(|l| l.kind() == "member_expression")
            .and_then(|l| field(l, "object"));
        let property = left.and_then(|l| field(l, "property"));
        let (Some(object), Some(property)) = (object, property) else {
            continue;
        };
        let name = text(src, property);
        if object.kind() != "this" || this_class(object).map(|c| c.id()) != Some(cls.id()) {
            continue;
        }
        let around = ancestors(object).take_while(|m| m.id() != body.id()).last();
        let name = (name, around.is_some_and(is_static));
        if places.contains(&name) {
            continue;
        }
        let (name, _) = name;
        fields.insert(name);
    }
    let mut out: Vec<String> = fields.into_iter().collect();
    sort_utf16(&mut out);
    out
}

/// The bases a class names in its `extends` (`basesOf`).
fn bases_of(src: &Source16, cls: Node<'_>) -> Vec<String> {
    let heritage = named(cls)
        .into_iter()
        .find(|c| c.kind() == "class_heritage");
    let ext = heritage.and_then(|h| named(h).into_iter().find(|c| c.kind() == "extends_clause"));
    match ext.and_then(|e| field(e, "value")) {
        None => Vec::new(),
        Some(v) if v.kind() == "identifier" => vec![text(src, v)],
        Some(_) => vec![String::new()],
    }
}

/// Whether an identifier sits where it is read as a value (`inValuePosition`): a call argument, an
/// array element, a spread, a return value, an object property value, an assigned, initial or
/// default value, a for-of's or for-in's right-hand side, the object of a member read, the object
/// or the index of an element access, an operand, a hole of a template string or of JSX, an arrow
/// function's body, a computed key, a `case`, a condition or a thrown value, and in a local export
/// specifier or a default export (`exports_name`). A callee, a target of an assignment and a name
/// in a type are none.
fn in_value_position(node: Node<'_>, typed: bool) -> bool {
    let Some(p) = node.parent() else {
        return false;
    };
    if node.kind() == "shorthand_property_identifier" {
        return p.kind() == "object";
    }
    match p.kind() {
        "arguments"
        | "array"
        | "return_statement"
        | "spread_element"
        | "template_substitution"
        | "jsx_expression"
        | "ternary_expression"
        | "yield_expression"
        | "throw_statement"
        | "sequence_expression" => true,
        "binary_expression" => misread_generic_call(p.parent(), typed)
            .is_none_or(|(callee, _)| callee.id() != node.id()),
        "unary_expression" | "await_expression" => !is_callee(p),
        kind if VALUE_WRAPPERS.contains(&kind) => !is_callee(p) && !is_target(p),
        "computed_property_name" => !p.parent().is_some_and(|member| {
            member.kind() == "property_signature" || METHOD_SIGNATURES.contains(&member.kind())
        }),
        "arrow_function" => is_field(p, "body", node),
        "for_statement" => is_field(p, "condition", node),
        "pair"
        | "variable_declarator"
        | "required_parameter"
        | "optional_parameter"
        | "public_field_definition"
        | "field_definition"
        | "enum_assignment"
        | "switch_case" => is_field(p, "value", node),
        "assignment_expression"
        | "augmented_assignment_expression"
        | "assignment_pattern"
        | "object_assignment_pattern"
        | "for_in_statement" => is_field(p, "right", node),
        "member_expression" => is_field(p, "object", node) && !in_type_query(p),
        "subscript_expression" => !in_type_query(p),
        _ => exports_name(node),
    }
}

/// Whether an identifier is a name a local export specifier or a default export gives other files.
fn exports_name(node: Node<'_>) -> bool {
    node.parent().is_some_and(|p| match p.kind() {
        "export_statement" => is_field(p, "value", node),
        "export_specifier" => {
            is_field(p, "name", node)
                && p.parent()
                    .and_then(|c| c.parent())
                    .and_then(|s| field(s, "source"))
                    .is_none()
        }
        _ => false,
    })
}

/// Whether a wrapper of a name is a call's callee, as `unwrap_callee` reads through it: the call's
/// own edge records that use.
fn is_callee(wrapper: Node<'_>) -> bool {
    let mut at = wrapper;
    for up in ancestors(wrapper) {
        if wrapped(at).is_err() {
            return false;
        }
        if up.kind() == "call_expression" {
            return is_field(up, "function", at);
        }
        at = up;
    }
    false
}

/// Whether a wrapper of a name is written to, as in `(total as number) = 1` and `[total!] = list`.
fn is_target(wrapper: Node<'_>) -> bool {
    let mut at = wrapper;
    for up in ancestors(wrapper) {
        match up.kind() {
            kind if VALUE_WRAPPERS.contains(&kind) => at = up,
            "assignment_expression"
            | "augmented_assignment_expression"
            | "assignment_pattern"
            | "object_assignment_pattern"
            | "for_in_statement" => return is_field(up, "left", at),
            "update_expression" | "array_pattern" | "rest_pattern" | "pair_pattern" => return true,
            _ => return false,
        }
    }
    false
}

/// Whether a chain of member reads and element accesses is the operand of a `typeof` in a type.
fn in_type_query(link: Node<'_>) -> bool {
    ancestors(link)
        .find(|up| !CHAIN_LINKS.contains(&up.kind()))
        .is_some_and(|up| up.kind() == "type_query")
}

/// What a parenthesis or a prefix operator wraps: `Err` for any other node (`treeSitterWrapped`).
fn wrapped(n: Node<'_>) -> Result<Option<Node<'_>>, ()> {
    if n.kind() == "parenthesized_expression" {
        return Ok(n.named_child(0));
    }
    if PREFIX_OPERATORS.contains(&n.kind()) {
        return Ok(field(n, "argument").or_else(|| n.named_child(0)));
    }
    Err(())
}

/// A call's callee read through every wrapper around it (`unwrapCallee`).
fn unwrap_callee(callee: Option<Node<'_>>) -> Option<Node<'_>> {
    let mut at = callee;
    while let Some(n) = at {
        match wrapped(n) {
            Ok(inner) => at = inner,
            Err(()) => break,
        }
    }
    at
}

/// `use<import("m").T>(a)` misread as comparisons: its callee and the import type
/// (`misreadGenericCall`). Only TypeScript and TSX, `typed`, have type arguments: in JavaScript the
/// same text is two comparisons and a dynamic import (trustmybot/code-graph#11).
fn misread_generic_call(node: Option<Node<'_>>, typed: bool) -> Option<(Node<'_>, Node<'_>)> {
    let node = node.filter(|n| typed && n.kind() == "binary_expression")?;
    field(node, "operator").filter(|o| o.kind() == ">")?;
    let left = field(node, "left").filter(|l| l.kind() == "binary_expression")?;
    field(left, "operator").filter(|o| o.kind() == "<")?;
    field(node, "right").filter(|r| r.kind() == "parenthesized_expression")?;
    let callee = field(left, "left")?;
    let written = field(left, "right")?;
    if callee.kind() != "identifier" && callee.kind() != "member_expression" {
        return None;
    }
    let mut at = Some(written);
    while let Some(m) = at.filter(|a| a.kind() == "member_expression") {
        at = field(m, "object");
    }
    let call = at.filter(|a| a.kind() == "call_expression")?;
    field(call, "function").filter(|f| f.kind() == "import")?;
    Some((callee, written))
}

/// A call's callee expression (`calleeOf`).
fn callee_of(call: Node<'_>, typed: bool) -> Option<Node<'_>> {
    if call.kind() == "binary_expression" {
        return misread_generic_call(Some(call), typed).map(|(callee, _)| callee);
    }
    let name = if call.kind() == "new_expression" {
        "constructor"
    } else {
        "function"
    };
    unwrap_callee(field(call, name))
}

/// The name a call's callee goes by: an identifier, or a member's property (`calleeName`).
fn callee_name(src: &Source16, call: Node<'_>, typed: bool) -> Option<String> {
    let callee = callee_of(call, typed)?;
    match callee.kind() {
        "identifier" => Some(text(src, callee)),
        "member_expression" => field(callee, "property").map(|p| text(src, p)),
        _ => None,
    }
}

/// Whether `import("m")` is written in a type (`importType`).
fn import_type(call: Node<'_>, typed: bool) -> bool {
    if field(call, "function").is_none_or(|f| f.kind() != "import") {
        return false;
    }
    let mut top = call;
    let mut up = call.parent();
    while let Some(m) = up.filter(|u| u.kind() == "member_expression") {
        top = m;
        up = m.parent();
    }
    let Some(up) = up else {
        return false;
    };
    if misread_generic_call(up.parent(), typed).is_some_and(|(_, t)| t.id() == top.id()) {
        return true;
    }
    if TYPE_AFTER.contains(&up.kind()) {
        return up.named_child(0).map(|n| n.id()) != Some(top.id());
    }
    up.kind() != "type_assertion" && up.kind().contains("type")
}

/// A function's name and how it is named (`FunctionName`).
struct FunctionName<'t> {
    kind: &'static str,
    name: String,
    unnamed: bool,
    reach: Option<&'static str>,
    anchor: Node<'t>,
}

/// A function's name (`functionName`): the name it binds or is bound to, else its own, else
/// where it is used.
fn function_name<'t>(
    src: &Source16,
    function: Node<'t>,
    cls: Option<&str>,
    typed: bool,
) -> FunctionName<'t> {
    let named_fn = |kind, name, reach, anchor| FunctionName {
        kind,
        name,
        unnamed: false,
        reach,
        anchor,
    };
    let qualified = |name: String| match cls {
        Some(c) => format!("{c}.{name}"),
        None => name,
    };
    let own = field(function, "name");
    if function.kind() == "method_definition" {
        let name = own.map_or_else(
            || format!("method at line {}", line(function)),
            |o| key_text(src, o),
        );
        if function.parent().is_some_and(|p| p.kind() == "class_body") {
            return named_fn(labels::METHOD, qualified(name), None, function);
        }
        return named_fn(labels::FUNCTION, name, Some("member"), function);
    }
    let mut at = function;
    let mut p = function.parent();
    while let Some(w) = p.filter(|w| VALUE_WRAPPERS.contains(&w.kind())) {
        at = w;
        p = w.parent();
    }
    match p.map(|p| (p, p.kind())) {
        Some((p, "variable_declarator")) if is_field(p, "value", at) => {
            if let Some(n) = field(p, "name").filter(|n| n.kind() == "identifier") {
                return named_fn(
                    labels::FUNCTION,
                    text(src, n),
                    None,
                    p.parent().unwrap_or(p),
                );
            }
        }
        Some((p, "pair")) if is_field(p, "value", at) => {
            if let Some(key) = field(p, "key") {
                return named_fn(labels::FUNCTION, key_text(src, key), Some("member"), p);
            }
        }
        Some((p, "public_field_definition" | "field_definition")) if is_field(p, "value", at) => {
            if let Some(n) = member_key(p) {
                return named_fn(labels::METHOD, qualified(key_text(src, n)), None, p);
            }
        }
        Some((p, "assignment_expression")) if is_field(p, "right", at) => {
            let left = field(p, "left");
            let n = match left.map(|l| l.kind()) {
                Some("member_expression") => left.and_then(|l| field(l, "property")),
                Some("identifier") => left,
                _ => None,
            };
            if let Some(n) = n {
                let reach = left
                    .is_some_and(|l| l.kind() == "member_expression")
                    .then_some("member");
                return named_fn(
                    labels::FUNCTION,
                    text(src, n),
                    reach,
                    p.parent().unwrap_or(p),
                );
            }
        }
        _ => {}
    }
    if let Some(own) = own {
        return named_fn(labels::FUNCTION, text(src, own), None, function);
    }
    let unnamed = |name: String| FunctionName {
        kind: labels::FUNCTION,
        name: clip(&name, UNNAMED_LABEL_MAX + 40),
        unnamed: true,
        reach: None,
        anchor: function,
    };
    if let Some(p) = p.filter(|p| p.kind() == "arguments")
        && let Some(call) = p.parent()
        && let Some(callee) = callee_name(src, call, typed)
    {
        let first = p.named_child(0);
        let label = first
            .filter(|f| f.id() != at.id())
            .and_then(|f| literal_text(src, f));
        let label = label.map_or_else(String::new, |l| {
            format!(" '{}'", clip(&one_line(&l), UNNAMED_LABEL_MAX))
        });
        return unnamed(format!("callback of `{callee}`{label}"));
    }
    if let Some(p) = p.filter(|p| p.kind() == "jsx_expression")
        && let Some(attr) = p.parent().filter(|a| a.kind() == "jsx_attribute")
        && let Some(name) = attr
            .named_child(0)
            .map(|n| text(src, n))
            .filter(|n| !n.is_empty())
    {
        return unnamed(format!("callback of `{name}`"));
    }
    if p.is_some_and(|p| p.kind() == "export_statement") {
        return unnamed("default export".to_string());
    }
    unnamed(format!("function at line {}", line(function)))
}

/// What a file binds that a call's lookup reaches after the functions and blocks around it
/// (`FileNames`): each import's name with its module, and every name any declaration binds.
struct FileNames {
    imports: HashMap<String, String>,
    declared: HashSet<String>,
}

/// `fileNames`.
fn file_names(src: &Source16, root: Node<'_>) -> FileNames {
    let mut imports = HashMap::new();
    let mut declared = HashSet::new();
    for stmt in descendants_of_type(root, &["import_statement"]) {
        let spec = field(stmt, "source").and_then(|s| literal_text(src, s));
        let clause = named(stmt)
            .into_iter()
            .find(|c| c.kind() == "import_clause");
        for c in clause.map(named).unwrap_or_default() {
            let local: Vec<String> = match c.kind() {
                "identifier" => vec![text(src, c)],
                "namespace_import" => named(c)
                    .into_iter()
                    .filter(|n| n.kind() == "identifier")
                    .map(|n| text(src, n))
                    .collect(),
                "named_imports" => named(c)
                    .into_iter()
                    .filter_map(|s| field(s, "alias").or_else(|| field(s, "name")))
                    .map(|n| text(src, n))
                    .collect(),
                _ => Vec::new(),
            };
            for name in local {
                if let Some(spec) = &spec {
                    imports.insert(name.clone(), spec.clone());
                }
                declared.insert(name);
            }
        }
        for n in named(stmt)
            .into_iter()
            .filter(|c| c.kind() == "import_require_clause")
        {
            if let Some(name) = named(n).into_iter().find(|c| c.kind() == "identifier") {
                declared.insert(text(src, name));
            }
        }
    }
    for d in descendants_of_type(root, &["variable_declarator"]) {
        declared.extend(pattern_names(src, field(d, "name")));
    }
    for d in descendants_of_type(root, DECLARATIONS) {
        if let Some(n) = field(d, "name") {
            declared.insert(text(src, n));
        }
    }
    FileNames { imports, declared }
}

/// The names a default or namespace import of a JSON file binds, each with its specifier (`jsonImports`).
fn json_imports(src: &Source16, root: Node<'_>) -> HashMap<String, String> {
    let mut bound = HashMap::new();
    for stmt in named(root)
        .into_iter()
        .filter(|c| c.kind() == "import_statement")
    {
        let Some(spec) = field(stmt, "source")
            .and_then(|s| literal_text(src, s))
            .filter(|s| s.ends_with(".json"))
        else {
            continue;
        };
        let clause = named(stmt)
            .into_iter()
            .find(|c| c.kind() == "import_clause");
        for c in clause.map(named).unwrap_or_default() {
            let name = match c.kind() {
                "identifier" => Some(c),
                "namespace_import" => named(c).into_iter().find(|n| n.kind() == "identifier"),
                _ => None,
            };
            if let Some(name) = name {
                bound.insert(text(src, name), spec.clone());
            }
        }
    }
    bound
}

/// The key path a use of a name reads by static access on it (`staticKeyPath`); `None` for a use
/// in a type or a write.
fn static_key_path(src: &Source16, name: Node<'_>) -> Option<Vec<String>> {
    let mut path = Vec::new();
    let mut at = name;
    while let Some(up) = at
        .parent()
        .filter(|up| field(*up, "object").is_some_and(|o| o.id() == at.id()))
    {
        let part = match up.kind() {
            "member_expression" => {
                let property = field(up, "property");
                let called = up.parent().is_some_and(|c| {
                    c.kind() == "call_expression"
                        && field(c, "function").is_some_and(|f| f.id() == up.id())
                });
                property
                    .filter(|p| p.kind() == "property_identifier" && !called)
                    .map(|p| text(src, p))
            }
            "subscript_expression" => field(up, "index")
                .filter(|i| i.kind() == "string")
                .and_then(|i| string_value(i, src)),
            _ => None,
        };
        let Some(part) = part else {
            break;
        };
        path.push(part);
        at = up;
    }
    let around = ancestors(at).find(|u| u.kind() != "member_expression");
    if around.is_some_and(|p| p.kind() == "type_query") {
        return None;
    }
    if written_chain(name) {
        None
    } else {
        Some(path)
    }
}

/// Whether a chain on a name is written by an assignment, an update or a delete (`writtenChain`).
fn written_chain(name: Node<'_>) -> bool {
    let mut top = name;
    while let Some(up) = top.parent().filter(|up| {
        CHAIN_LINKS.contains(&up.kind()) && field(*up, "object").is_some_and(|o| o.id() == top.id())
    }) {
        top = up;
    }
    if top.id() == name.id() {
        return false;
    }
    let Some(up) = top.parent() else {
        return false;
    };
    let is_top = |f: Option<Node<'_>>| f.is_some_and(|f| f.id() == top.id());
    match up.kind() {
        "assignment_expression" | "augmented_assignment_expression" => is_top(field(up, "left")),
        "update_expression" => is_top(field(up, "argument")),
        "unary_expression" => {
            field(up, "operator").is_some_and(|o| o.kind() == "delete")
                && is_top(field(up, "argument"))
        }
        _ => false,
    }
}

/// The text of a pair's `description:` value built from string literals (`descriptionText`).
fn description_text(src: &Source16, pair: Node<'_>) -> Option<String> {
    let key = field(pair, "key")?;
    if text(src, key).replace(['\'', '"'], "") != "description" {
        return None;
    }
    let value = field(pair, "value").filter(|v| {
        [
            "string",
            "template_string",
            "binary_expression",
            "parenthesized_expression",
        ]
        .contains(&v.kind())
    })?;
    let parts: String = descendants_of_type(value, &["string_fragment", "escape_sequence"])
        .into_iter()
        .map(|n| text(src, n))
        .collect();
    let joined = one_line(&parts);
    let letters = joined
        .as_bytes()
        .windows(3)
        .any(|w| w.iter().all(u8::is_ascii_alphabetic));
    letters.then_some(joined)
}

/// The name a file exports its default under, and the name an import of it reads (`export default`).
const DEFAULT: &str = "default";

/// The name a default import binds, as `import Name from` writes it.
fn default_import(statement: Node<'_>) -> Option<Node<'_>> {
    named(statement)
        .into_iter()
        .find(|c| c.kind() == "import_clause")
        .and_then(|clause| named(clause).into_iter().find(|c| c.kind() == "identifier"))
}

/// Whether a clause's name is one an import or an export can name: `default` is a keyword there.
fn is_exported_name(name: Node<'_>) -> bool {
    name.kind() == "identifier" || name.kind() == DEFAULT
}

/// Whether an import or export statement, or one name of it, is marked `type`: it takes a type alone.
/// A name that is itself `type`, as in `import type from`, is an identifier and no mark. The grammar
/// has no `export type * from`, and reads its mark as an error beside the star.
fn marked_type(src: &Source16, node: Node<'_>) -> bool {
    children(node)
        .into_iter()
        .any(|c| !c.is_named() && c.kind() == "type" || c.is_error() && text(src, c) == "type")
}

/// The module an import specifier's statement imports, without its quotes (`importSource`).
fn import_source(src: &Source16, specifier: Node<'_>) -> Option<String> {
    let stmt = ancestors(specifier).find(|s| s.kind() == "import_statement");
    field(stmt?, "source").map(|s| inner_text(src, s))
}

/// Where the lookup of a loaded module's member ends when the module is no file named by its path.
pub fn outside_module(module: &str) -> Option<ExternalLookup> {
    (!module.starts_with('.') && !paths::is_made(module)).then(|| ExternalLookup::Import {
        module: module.to_string(),
        searched: None,
    })
}

/// The scope, class, container and owner a walk passes down (`visit`'s arguments).
#[derive(Clone)]
struct Around {
    scope: usize,
    cls: Option<String>,
    container: usize,
    owner: usize,
    /// The interface, the type alias or the method with no body whose types these are.
    written_type: Option<usize>,
}

/// What a member is called on or read from: the class its object is typed as, else the object as
/// written; the type of the file it is typed as when that is no class; how the name is bound; and
/// where a lookup of the member ends outside the repo.
struct WrittenReceiver {
    name: String,
    declared: Option<String>,
    bound: Option<&'static str>,
    external: Option<ExternalLookup>,
}

/// The walk of one file (`extractTs`).
struct Walk<'t, 's> {
    src: &'s Source16,
    /// Whether the file is TypeScript or TSX, whose calls may have type arguments.
    typed: bool,
    out: Collector,
    module: usize,
    types: ReceiverTypes<'t, 's>,
    bindings: ModuleBindings,
    names: FileNames,
    loads: Loads<'t, 's>,
    constants: Constants<'t, 's>,
    imported: HashMap<String, (String, String)>,
    /// The names of `imported` whose import takes a type alone.
    type_imports: HashSet<String>,
    referenced: HashSet<String>,
    /// The keys `referenced` got since `either_way` last began.
    new_keys: Vec<String>,
    /// For each path read as unknown, the keys of the edges written so.
    referenced_unknown: HashMap<String, HashSet<String>>,
    unfinished: Vec<UnfinishedPath>,
    settings_data: HashMap<String, String>,
    made: HashMap<usize, usize>,
    around: HashMap<usize, Around>,
    /// The `static_modifiers` of each class body met so far.
    static_modifiers: HashSet<usize>,
    /// The names handed bare to a database call as its SQL.
    sql_bound: HashSet<String>,
    /// The lines a `language=` comment marks, each with whether it marks SQL.
    language_marked: HashMap<u32, bool>,
    /// The uses of a type met so far, looked up once every symbol is made (`write_type_uses`).
    type_uses: Vec<TypeUse<'t>>,
    /// The row of each declaration of a type, by its node.
    type_rows: HashMap<usize, usize>,
    /// The rows of the types a namespace or a block declares.
    types_below: HashSet<usize>,
    /// The declarations of the type at each row.
    types_written: HashMap<usize, Vec<Node<'t>>>,
    /// The rows of each name, of the first `rows_named` symbols (`file_symbol`).
    rows_by_name: HashMap<String, Vec<usize>>,
    rows_named: usize,
    /// The first class each scope declares by each name, by its `type_place`.
    classes: HashMap<String, Node<'t>>,
    /// The functions and classes met as values so far, joined at the end (`write_function_values`).
    function_values: FunctionValues<'t>,
    /// The accesses of a field met so far, looked up once every symbol is made (`write_field_uses`).
    field_uses: Vec<FieldUse<'t>>,
    namespace_fields: NamespaceFields,
    field_types: FieldTypes<'t>,
    /// The names the class merged with an interface declares, by its body.
    merged_names: HashMap<usize, HashSet<String>>,
    /// Whether the file declares a namespace, whose variables a bare name may read.
    has_namespace: bool,
}

impl<'t> Walk<'t, '_> {
    fn text(&self, node: Node<'_>) -> String {
        self.src.text(node)
    }

    /// Where a call's lookup ends past the file's own names (`externalMark`).
    fn external_mark(&self, name: &str, member: Option<&str>) -> Option<ExternalLookup> {
        if let Some(module) = self.names.imports.get(name) {
            return (!module.starts_with('.')).then(|| ExternalLookup::Import {
                module: module.clone(),
                searched: None,
            });
        }
        if self.names.declared.contains(name) {
            return None;
        }
        let global = globals::GLOBALS.get(name)?;
        member
            .is_none_or(|m| global.contains(m))
            .then(|| ExternalLookup::builtin(name))
    }

    fn target(&self, name: &str) -> String {
        self.bindings
            .aliases
            .get(name)
            .cloned()
            .unwrap_or_else(|| name.to_string())
    }

    fn alias_source(&self, name: &str) -> Option<String> {
        if !self.bindings.aliases.contains_key(name) {
            return None;
        }
        self.imported.get(name).map(|(_, source)| source.clone())
    }

    /// A static key read on a JSON import's name (`keyRead`).
    fn key_read(&mut self, scope: usize, at: Node<'_>) {
        let name = self.text(at);
        let Some(file) = self.settings_data.get(&name).cloned() else {
            return;
        };
        if local_binding(at, &name, self.src).is_some() {
            return;
        }
        let Some(path) = static_key_path(self.src, at).filter(|p| !p.is_empty()) else {
            return;
        };
        let setting = setting_name(&path);
        let key = format!("{scope}\u{0}reads_config\u{0}{file}\u{0}{setting}");
        if !self.first_use(key) {
            return;
        }
        self.out.push_edge(ExtractedEdge {
            src: scope,
            kind: "reads_config".to_string(),
            dst_name: setting,
            line: line(at),
            hint: Some(file),
            pos: Some(start(at)),
            key: Some(path),
            ..Default::default()
        });
    }

    /// Whether no edge of this key is written yet; it now is.
    fn first_use(&mut self, key: String) -> bool {
        if self.referenced.contains(&key) {
            return false;
        }
        if let Some(path) = self.loads.unfinished.unknown() {
            return self.referenced_unknown.entry(path).or_default().insert(key);
        }
        // Where that path is unknown, an edge before this one has the key.
        for (path, keys) in &self.referenced_unknown {
            if keys.contains(&key) {
                self.loads.unfinished.ask(path);
            }
        }
        self.new_keys.push(key.clone());
        self.referenced.insert(key)
    }

    /// Writes the edges of one node by `write`. When they rest on a load whose path other files give a
    /// part of, it is written again as if that path were unknown, and what differs is kept beside.
    fn either_way(&mut self, write: impl Fn(&mut Self)) {
        let at = self.out.edge_count();
        self.new_keys.clear();
        self.loads.unfinished.take_asked();
        write(self);
        for path in self.loads.unfinished.take_asked() {
            let known = self.out.take_edges(at);
            for key in &self.new_keys {
                self.referenced.remove(key);
            }
            self.loads.unfinished.set_unknown(Some(path.clone()));
            write(self);
            self.loads.unfinished.set_unknown(None);
            self.referenced.extend(self.new_keys.iter().cloned());
            let edges = self.out.take_edges(at);
            if edges != known {
                let change = EdgeChange {
                    at,
                    count: known.len(),
                    edges,
                };
                match self.unfinished.iter_mut().find(|u| u.path == path) {
                    Some(unfinished) => unfinished.changes.push(change),
                    None => self.unfinished.push(UnfinishedPath {
                        path,
                        changes: vec![change],
                    }),
                }
            }
            for edge in known {
                self.out.push_edge(edge);
            }
        }
    }

    /// An edge to the export `name` of a module the file loads, used at `at`; `local` is the name
    /// the code writes there, none for a member of the module, and `of_file` whether a variable of
    /// the file holds it.
    fn loaded_edge(
        &self,
        (scope, kind): (usize, &str),
        module: &str,
        name: &str,
        (local, of_file): (Option<String>, bool),
        at: Node<'_>,
    ) -> ExtractedEdge {
        let bound = if of_file { LOADED_VARIABLE } else { LOADED };
        ExtractedEdge {
            src: scope,
            kind: kind.to_string(),
            dst_name: name.to_string(),
            line: line(at),
            hint: Some(module.to_string()),
            bound: Some(bound.to_string()),
            local,
            pos: Some(start(at)),
            ..Default::default()
        }
    }

    /// Writes an edge that is no call once for its source, kind, target and module.
    fn push_once(&mut self, edge: ExtractedEdge) {
        let key = format!(
            "{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}\u{0}{}",
            edge.src,
            edge.kind,
            edge.dst_name,
            edge.bound.as_deref().unwrap_or(""),
            edge.hint.as_deref().unwrap_or(""),
            edge.local.as_deref().unwrap_or("")
        );
        if self.first_use(key) {
            self.out.push_edge(edge);
        }
    }

    /// The import of one name of a loaded module, which binds nothing outside the code around it.
    fn loaded_import(&mut self, module: &str, name: &str, local: Option<String>, at: Node<'_>) {
        self.push_once(ExtractedEdge {
            src: self.module,
            kind: "imports".to_string(),
            dst_name: name.to_string(),
            line: line(at),
            hint: Some(module.to_string()),
            bound: Some("import".to_string()),
            local,
            ..Default::default()
        });
    }

    /// The import of the member `m.X` of a loaded module that a name holds; a member taken from the
    /// load itself is imported there.
    fn import_member(&mut self, module: &str, name: &str, member: Node<'_>) {
        if field(member, "object").is_some_and(|o| o.kind() == "identifier") {
            self.loaded_import(module, name, None, member);
        }
    }

    /// The imports of a call that loads a module: each name it takes, or the module as a whole; and
    /// for a path that cannot be known, one import that names none.
    fn load(&mut self, call: Node<'t>) {
        let Some(load) = self.loads.of_call(call).cloned() else {
            return;
        };
        let unknown = |module: &String| self.loads.unfinished.is_unknown(module);
        if let Some(module) = load.module.filter(|m| !unknown(m)) {
            for taken in load.names {
                self.loaded_import(&module, &taken.name, taken.local, call);
            }
        } else {
            self.out.push_edge(ExtractedEdge {
                src: self.module,
                kind: "imports".to_string(),
                dst_name: load.written,
                line: line(call),
                hint: Some(UNKNOWN_PATH.to_string()),
                bound: Some("import".to_string()),
                pos: Some(start(call)),
                ..Default::default()
            });
        }
    }

    /// The files a call runs in a process of their own, or reads as text; and for a process whose
    /// arguments cannot be known, one run that names no script.
    fn files_used(&mut self, call: Node<'t>, scope: usize) {
        let FilesUsed { files, unread } = self.loads.files_used(call, &self.types);
        if let Some(list) = unread {
            self.push_once(ExtractedEdge {
                src: self.module,
                kind: RUNS.to_string(),
                dst_name: clip(&one_line(&self.text(list)), UNKNOWN_TEXT_MAX),
                line: line(list),
                hint: Some(UNKNOWN_PATH.to_string()),
                ..Default::default()
            });
        }
        for used in files {
            let name = if paths::is_made(&used.path) {
                ""
            } else {
                used.path.rsplit('/').next().unwrap_or(&used.path)
            };
            self.out.push_edge(ExtractedEdge {
                src: scope,
                kind: used.kind.to_string(),
                dst_name: name.to_string(),
                line: line(used.at),
                hint: Some(used.path.clone()),
                pos: Some(start(used.at)),
                ..Default::default()
            });
        }
    }

    /// A member of a loaded module used at `member`: its import, and the use as `kind`.
    fn loaded_member(&mut self, scope: usize, kind: &str, member: Node<'t>) -> bool {
        let Some((module, property)) = self.module_member(member) else {
            return false;
        };
        let name = text(self.src, property);
        self.import_member(&module, &name, member);
        let mut edge = self.loaded_edge((scope, kind), &module, &name, (None, false), property);
        if kind == VALUE_REFERENCE {
            edge.external = outside_module(&module);
        }
        self.push_once(edge);
        true
    }

    /// The module and the property of `m.X` when `m` is a module the file loads.
    fn module_member(&self, member: Node<'t>) -> Option<(String, Node<'t>)> {
        let property = field(member, "property")
            .filter(|p| matches!(p.kind(), "property_identifier" | "identifier"))?;
        let module = self
            .loads
            .module_of(field(member, "object")?, &self.types)?
            .to_string();
        Some((module, property))
    }

    /// Whether the name at `node` holds an export of a module the file loads.
    fn holds_loaded(&self, node: Node<'t>) -> bool {
        matches!(
            self.loads.held_by(node, &self.types),
            Some(Taken::Name { .. })
        )
    }

    /// The `instantiates` edge `write` makes in `scope` for what is no call expression and no base of
    /// `scope`: a JSX element, or the base of a class expression, named by the bare name `name` when
    /// it is one. Where a class's body holds it outside a method, in a field initializer or a static
    /// block, it is made where the class is set up, as a `new` there is: it is marked as `made`, with
    /// where its lookup ends as a call's has. So the class's own `extends` clause stays its one
    /// `instantiates` edge with no state, which is how a reader knows a base class.
    fn made_in_body(&mut self, scope: usize, name: Option<&str>, write: impl Fn(&mut Self)) {
        let first = self.out.edge_count();
        write(self);
        if self.out.symbols()[scope].kind != labels::TYPE {
            return;
        }
        for mut edge in self.out.take_edges(first) {
            if edge.kind == "instantiates" {
                edge.made = Some(1);
                // A name bound in no scope around it is the file's own or an import's.
                if matches!(edge.bound.as_deref(), None | Some("import")) {
                    edge.external = name.and_then(|name| self.external_mark(name, None));
                }
            }
            self.out.push_edge(edge);
        }
    }

    /// The `instantiates` edge of a class whose `extends` clause names a member, `ns.Base`.
    fn member_base(&mut self, scope: usize, base: Node<'t>) {
        if self.loaded_member(scope, "instantiates", base) {
            return;
        }
        if let Some(edge) = self.member_edge(base, scope) {
            self.push_once(ExtractedEdge {
                kind: "instantiates".to_string(),
                external: None,
                ..edge
            });
        }
    }

    /// A bare name as the language looks it up (`reference`).
    fn reference(&mut self, scope: usize, kind: &str, name: &str, at: Node<'t>) {
        let edge = self.name_edge(scope, kind, name, at);
        self.push_once(edge);
    }

    /// The edge to what a bare name written at `at` is, as the language looks it up.
    fn name_edge(&self, scope: usize, kind: &str, name: &str, at: Node<'t>) -> ExtractedEdge {
        if let Some(Taken::Name {
            module,
            name: export,
            of_file,
        }) = self.loads.held_by(at, &self.types)
        {
            // A variable of the file that is only exported is not read, but what it holds is used.
            let of_file = *of_file && !exports_name(at);
            return self.loaded_edge(
                (scope, kind),
                module,
                export,
                (Some(name.to_string()), of_file),
                at,
            );
        }
        let local = local_binding(at, name, self.src);
        let dst = if local.is_none() {
            self.target(name)
        } else {
            name.to_string()
        };
        let spec = if local.is_none() {
            self.alias_source(name)
        } else {
            None
        };
        let bound = if spec.is_some() {
            Some("import")
        } else {
            local.map(Local::bound)
        };
        let hint = spec.or_else(|| match local {
            Some(Local::Function(line)) => Some(line.to_string()),
            _ => None,
        });
        ExtractedEdge {
            src: scope,
            kind: kind.to_string(),
            dst_name: dst,
            line: line(at),
            hint,
            bound: bound.map(str::to_string),
            pos: Some(start(at)),
            ..Default::default()
        }
    }

    /// A file-level declaration's signature (`dataSignature`).
    fn data_signature(&self, decl: Node<'_>, body_start: Option<usize>) -> String {
        let to = body_start.unwrap_or_else(|| end(decl).min(start(decl) + DATA_SIGNATURE_TEXT));
        let written = String::from_utf16_lossy(self.src.slice(start(decl), to));
        clip(&one_line(&written), SIGNATURE_MAX)
    }

    /// Whether a name read as a value is the file's own or an import, which no binding around it
    /// hides. A variable of the file that is only exported is not read, nor is an import that the file
    /// exports again, `export { x }`, which has its own edge (`re_export`).
    fn bound_value(&self, node: Node<'_>, name: &str) -> bool {
        let of_file = self.bindings.names.contains(name)
            || (self.bindings.variables.contains(name) && !exports_name(node));
        let passed_on = self.imported.contains_key(name)
            && node
                .parent()
                .is_some_and(|p| p.kind() == "export_specifier");
        of_file
            && !passed_on
            && local_binding(node, name, self.src).is_none()
            && !self.types.hides(node, name)
    }

    /// `definition`: a type, field or declared method's symbol.
    fn definition(
        &mut self,
        node: Node<'_>,
        kind: &str,
        name: String,
        parent: usize,
        key: Option<String>,
    ) -> usize {
        let function = kind == labels::FUNCTION || kind == labels::METHOD;
        let symbol = ExtractedSymbol {
            kind: kind.to_string(),
            qualified_name: name,
            signature: signature_of(node, self.src, COMMENT_TYPES),
            doc: doc_of(node, self.src),
            start_line: symbol_start_after(self.src, node, |p| {
                self.static_modifiers.contains(&p.id())
            }),
            end_line: end_line(node),
            body_hash: normalized_hash(node, self.src),
            exported: u32::from(
                node.parent()
                    .is_some_and(|p| p.kind() == "export_statement")
                    || lone_export(self.src, node).is_some(),
            ),
            default_export: is_default_export(node).then_some(1),
            parent: Some(parent),
            params_json_after_parent: function.then(|| params_json(node, self.src)),
            ..Default::default()
        };
        self.out.symbol(symbol, key)
    }

    /// The row of the class `node` named `name`, in `container`. It is made on the first call.
    fn class_row(&mut self, node: Node<'_>, name: String, container: usize) -> usize {
        let key = format!("class\u{0}{}", start(node));
        let row = self.definition(node, labels::TYPE, name, container, Some(key));
        self.out.symbol_mut(row).makes_objects = Some(1);
        row
    }

    /// The first symbol of the file named `name`, those declared in a namespace or a block of it left
    /// out, when a type there has that name too: a lookup by the name alone may find that one.
    fn file_symbol(&mut self, name: &str) -> Option<usize> {
        let symbols = self.out.symbols();
        for (row, symbol) in symbols.iter().enumerate().skip(self.rows_named) {
            let rows = self.rows_by_name.entry(symbol.qualified_name.clone());
            rows.or_default().push(row);
        }
        self.rows_named = symbols.len();
        let below = &self.types_below;
        let of_file = |row: &&usize| {
            symbols[**row].parent == Some(self.module) && symbols[**row].reach.is_none()
        };
        let mut named = self.rows_by_name.get(name)?.iter().filter(of_file);
        named
            .clone()
            .any(|row| below.contains(row))
            .then(|| named.find(|row| !below.contains(row)))
            .flatten()
            .copied()
    }

    /// What the types the file declares say of their members.
    fn data_members(&self) -> DataMembers<'_> {
        DataMembers {
            src: self.src,
            imports: &self.names.imports,
        }
    }

    /// Keeps the members of the type at `row` that hold no function.
    fn keep_data(&mut self, row: usize, members: Vec<String>) {
        add_names(&mut self.out.symbol_mut(row).data, members);
    }

    /// Adds the bases one declaration of the type at `row` names.
    fn keep_bases(&mut self, row: usize, bases: Vec<String>) {
        add_names(&mut self.out.symbol_mut(row).bases, bases);
    }

    fn global_variable(
        &mut self,
        name: String,
        signature: String,
        doc: String,
        lines: (u32, u32),
        body_hash: String,
        exported: bool,
    ) -> usize {
        self.out.symbol(
            ExtractedSymbol {
                kind: labels::GLOBAL_VARIABLE.to_string(),
                qualified_name: name,
                signature,
                doc,
                start_line: lines.0,
                end_line: lines.1,
                body_hash,
                exported: u32::from(exported),
                parent: Some(self.module),
                ..Default::default()
            },
            None,
        )
    }

    fn visit(&mut self, node: Node<'t>, at: &Around) {
        let mut inner = at.clone();
        let t = node.kind();
        let src = self.src;
        let name = || field(node, "name").map(|n| text(src, n));
        if self.typed && is_type_use(node) {
            self.type_uses.push(TypeUse {
                owner: at.written_type.unwrap_or(at.scope),
                at: node,
                // A class expression has no symbol of its own to implement anything.
                heritage: in_heritage(node) && (at.written_type.is_some() || at.cls.is_some()),
            });
        }
        if may_use_field(t) && (self.has_namespace || !t.contains("identifier")) {
            self.field_uses.push(FieldUse {
                scope: at.scope,
                at: node,
            });
        }
        if t == "jsx_attribute" {
            for used in selectors::selector_uses(src, node) {
                self.push_once(ExtractedEdge {
                    src: at.scope,
                    kind: SELECTOR_USE.to_string(),
                    dst_name: used.name,
                    line: line(used.at),
                    local: used.local,
                    ..Default::default()
                });
            }
        }
        if FUNCTION_NODES.contains(&t) {
            self.function(node, at, &mut inner);
        } else if CLASS_DECLARATIONS.contains(&t) {
            if let Some(n) = name().filter(|n| !n.is_empty()) {
                let row = self.class_row(node, n.clone(), at.container);
                self.keep_type_row(node, row);
                self.keep_declared(node, row);
                self.keep_bases(row, bases_of(src, node));
                let fields = fields_of(src, node);
                let symbol = self.out.symbol_mut(row);
                if !fields.is_empty() {
                    symbol.fields = Some(fields);
                }
                let data = self.data_members();
                let held: Vec<String> = field(node, "body")
                    .map(|body| class_fields(src, body))
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|(f, _)| data.declared(*f))
                    .map(|(_, name)| name)
                    .collect();
                self.keep_data(row, held);
                inner = Around {
                    scope: row,
                    cls: Some(n),
                    container: row,
                    owner: row,
                    written_type: None,
                };
            }
        } else if t == "class" {
            inner.cls = None;
        } else if t == "class_body" {
            self.static_modifiers.extend(static_modifiers(src, node));
            for (f, n) in class_fields(src, node) {
                let qualified = at
                    .cls
                    .as_ref()
                    .map_or_else(|| n.clone(), |c| format!("{c}.{n}"));
                let key = format!("field\u{0}{}", start(f));
                let row = self.definition(f, labels::FIELD, qualified, at.container, Some(key));
                let symbol = self.out.symbol_mut(row);
                symbol.on_type = is_static(f).then_some(1);
                if at.cls.is_none() {
                    symbol.reach = Some("member".to_string());
                }
            }
        } else if t == "interface_declaration" {
            if let Some(n) = name().filter(|n| !n.is_empty()) {
                let place = type_place(src, node, &n);
                // A class and an interface of one name in one scope are one type: the class, which
                // runs, with what the interface says of it.
                let row = match self.classes.get(&place).copied() {
                    Some(class) => self.class_row(class, n, at.container),
                    None => self.definition(node, labels::TYPE, n, at.container, Some(place)),
                };
                self.keep_type_row(node, row);
                self.keep_data(row, self.data_members().of_type(node));
                self.keep_bases(row, interface_bases(src, node));
                inner.container = row;
                inner.written_type = Some(row);
            }
        } else if t == "property_signature" {
            self.property_field(node, at.container);
        } else if t == "internal_module" || t == "module" {
            self.namespace(node);
        } else if METHOD_SIGNATURES.contains(&t) {
            if let Some((owner, method, key)) = bodiless_method(src, node) {
                let row = self.definition(
                    node,
                    labels::METHOD,
                    format!("{owner}.{method}"),
                    at.container,
                    Some(key),
                );
                let of_class = kind_in(node.parent(), &["class_body"])
                    || self.out.symbols()[at.container].makes_objects == Some(1);
                let symbol = self.out.symbol_mut(row);
                symbol.end_line = end_line(node);
                symbol.getter = is_paired_getter(src, node).then_some(1);
                // A class's member with no body, one of an interface merged with it too, has no code
                // of its own, so no hash of it: that tells it from one the class runs. The word
                // `abstract` says so already.
                if node.kind() == "method_signature" && of_class {
                    symbol.body_hash = String::new();
                }
                inner.written_type = Some(row);
            }
        } else if t == "type_alias_declaration" || t == "enum_declaration" {
            if let Some(n) = name().filter(|n| !n.is_empty()) {
                let place = type_place(src, node, &n);
                let row = self.definition(node, labels::TYPE, n, at.container, Some(place));
                self.keep_type_row(node, row);
                self.keep_data(row, self.data_members().of_type(node));
                if t == "type_alias_declaration" {
                    inner.container = row;
                    inner.written_type = Some(row);
                }
            }
        } else if t == "variable_declarator" && at.scope == self.module {
            self.file_declarator(node, &mut inner);
        } else if t == "for_in_statement" && at.scope == self.module && loop_var_of_file(node, src)
        {
            self.file_loop_var(node);
        } else if ((t == "call_expression" || t == "new_expression")
            && !import_type(node, self.typed))
            || misread_generic_call(Some(node), self.typed).is_some()
        {
            self.either_way(|walk| {
                walk.call(node, at.scope);
                walk.load(node);
                walk.files_used(node, at.scope);
            });
        } else if t == "export_statement" && node.parent().is_some_and(|p| p.kind() == "program") {
            self.reexports(node);
        } else if t == "import_statement" {
            let spec = field(node, "source").map(|s| inner_text(src, s));
            let types_alone = marked_type(src, node);
            if selectors::binds_nothing(node)
                && let Some(module) = &spec
            {
                self.out.push_edge(ExtractedEdge {
                    src: self.module,
                    kind: UNBOUND_IMPORT.to_string(),
                    dst_name: module.clone(),
                    line: line(node),
                    hint: spec.clone(),
                    ..Default::default()
                });
            }
            if let Some(local) = default_import(node) {
                self.out.push_edge(ExtractedEdge {
                    src: self.module,
                    kind: "imports".to_string(),
                    dst_name: DEFAULT.to_string(),
                    line: line(node),
                    hint: spec.clone(),
                    local: Some(text(src, local)),
                    type_only: types_alone.then_some(1),
                    ..Default::default()
                });
            }
            for local in descendants_of_type(node, &["namespace_import"])
                .into_iter()
                .filter_map(|n| n.named_child(0))
            {
                self.out.push_edge(ExtractedEdge {
                    src: self.module,
                    kind: "imports".to_string(),
                    dst_name: WHOLE_MODULE.to_string(),
                    line: line(node),
                    hint: spec.clone(),
                    local: Some(text(src, local)),
                    type_only: types_alone.then_some(1),
                    ..Default::default()
                });
            }
            // `import X = require("./m")` takes the module as a whole.
            for clause in named(node)
                .into_iter()
                .filter(|c| c.kind() == "import_require_clause")
            {
                let module = field(clause, "source").map(|s| inner_text(src, s));
                self.out.push_edge(ExtractedEdge {
                    src: self.module,
                    kind: "imports".to_string(),
                    dst_name: WHOLE_MODULE.to_string(),
                    line: line(node),
                    hint: module,
                    local: clause.named_child(0).map(|n| text(src, n)),
                    type_only: types_alone.then_some(1),
                    ..Default::default()
                });
            }
            for s in descendants_of_type(node, &["import_specifier"]) {
                let Some(n) = field(s, "name")
                    .map(|n| text(src, n))
                    .filter(|n| !n.is_empty())
                else {
                    continue;
                };
                let local = field(s, "alias")
                    .map(|a| text(src, a))
                    .filter(|a| !a.is_empty());
                self.out.push_edge(ExtractedEdge {
                    src: self.module,
                    kind: "imports".to_string(),
                    dst_name: n,
                    line: line(node),
                    hint: spec.clone(),
                    local,
                    type_only: (types_alone || marked_type(src, s)).then_some(1),
                    ..Default::default()
                });
            }
            return;
        } else if t == "pair" {
            if at.owner != self.module
                && let Some(description) = description_text(src, node)
            {
                let owner = self.out.symbol_mut(at.owner);
                let doc = if owner.doc.is_empty() {
                    description
                } else {
                    format!("{} {description}", owner.doc)
                };
                owner.doc = clip(&doc, DOC_MAX);
            }
        } else if t == "identifier" || t == "shorthand_property_identifier" {
            let name = text(src, node);
            if in_value_position(node, self.typed) {
                self.either_way(|walk| {
                    if walk.holds_loaded(node) || walk.bound_value(node, &name) {
                        walk.reference(at.scope, VALUE_REFERENCE, &name, node);
                    }
                });
            }
            self.either_way(|walk| walk.module_use(node, at.scope));
            self.keep_read(node, at.scope);
            if t == "identifier" {
                self.key_read(at.scope, node);
            }
        } else if CHAIN_LINKS.contains(&t) && in_value_position(node, self.typed) {
            self.either_way(|walk| walk.member_read(node, at.scope));
        } else if let Some(base) = extended(node) {
            if base.kind() == "identifier" {
                let name = text(src, base);
                // A class expression has no symbol of its own: its base is no base of the class
                // whose body writes it.
                let own = at.cls.is_some();
                self.either_way(|walk| {
                    if own {
                        walk.reference(at.scope, "instantiates", &name, base);
                    } else {
                        walk.made_in_body(at.scope, Some(&name), |walk| {
                            walk.reference(at.scope, "instantiates", &name, base);
                        });
                    }
                });
            } else if base.kind() == "member_expression" && at.cls.is_some() {
                self.either_way(|walk| walk.member_base(at.scope, base));
            }
        } else if t == "jsx_opening_element" || t == "jsx_self_closing_element" {
            if let Some(tag) = field(node, "name").filter(|n| n.kind() == "identifier") {
                let tag_name = text(src, tag);
                if tag_name.starts_with(|c: char| c.is_ascii_uppercase()) {
                    self.either_way(|walk| {
                        walk.made_in_body(at.scope, Some(&tag_name), |walk| {
                            walk.reference(at.scope, "instantiates", &tag_name, tag);
                        });
                    });
                }
            } else if let Some(tag) = field(node, "name") {
                self.either_way(|walk| {
                    walk.made_in_body(at.scope, None, |walk| {
                        walk.loaded_member(at.scope, "instantiates", tag);
                    });
                });
            }
        } else if (t == "string" || t == "template_string" || is_plus(Some(node)))
            && !is_plus(node.parent())
        {
            self.sql_string(node, at.scope);
        }
        if FUNCTION_NODES.contains(&t) {
            self.around.insert(node.id(), at.clone());
        }
        // A decorator runs when the thing it decorates is defined: a parameter's belongs to what
        // encloses its function.
        let decorated = node
            .parent()
            .filter(|p| p.kind() == "formal_parameters")
            .and_then(|p| p.parent())
            .and_then(|f| self.around.get(&f.id()).cloned());
        for c in named(node) {
            if c.kind() != "decorator" {
                self.visit(c, &inner);
            } else if let Some(d) = &decorated {
                self.visit(c, d);
            } else {
                self.visit(c, at);
            }
        }
    }

    /// A function node: its symbol, unless the walk made it before reaching it.
    fn function(&mut self, node: Node<'t>, at: &Around, inner: &mut Around) {
        if let Some(&known) = self.made.get(&node.id()) {
            inner.scope = known;
            inner.container = known;
            return;
        }
        let src = self.src;
        let f = function_name(src, node, at.cls.as_deref(), self.typed);
        let body = field(node, "body");
        let anchor = if f.unnamed { node } else { f.anchor };
        let to = body.map_or_else(|| end(node).min(start(anchor) + 160), start);
        let signature = clip(
            &one_line(&String::from_utf16_lossy(src.slice(start(anchor), to))),
            SIGNATURE_MAX,
        );
        let exported = anchor
            .parent()
            .is_some_and(|p| p.kind() == "export_statement")
            || node
                .parent()
                .is_some_and(|p| p.kind() == "export_statement")
            || lone_export(src, node).is_some();
        let container_makes_objects = self.out.symbol_mut(at.container).makes_objects == Some(1);
        let reach = match f.reach {
            Some(r) => Some(r.to_string()),
            None if at.container != self.module && !container_makes_objects => {
                Some("nested".to_string())
            }
            None => None,
        };
        let symbol = ExtractedSymbol {
            kind: f.kind.to_string(),
            qualified_name: f.name,
            signature,
            doc: if f.unnamed {
                String::new()
            } else {
                doc_of(anchor, src)
            },
            start_line: symbol_start_after(src, field_of(node).unwrap_or(node), |p| {
                self.static_modifiers.contains(&p.id())
            }),
            end_line: end_line(node),
            body_hash: normalized_hash(node, src),
            exported: u32::from(exported),
            default_export: (is_default_export(anchor) || is_default_export(node)).then_some(1),
            params_json: Some(params_json(node, src)),
            parent: Some(at.container),
            unnamed: f.unnamed.then_some(1),
            owner: f.unnamed.then_some(at.owner),
            reach,
            getter: (node.kind() == "method_definition" && is_paired_getter(src, node))
                .then_some(1),
            ..Default::default()
        };
        let row = self.out.symbol(symbol, Some(function_key(start(node))));
        let constructor = node.kind() == "method_definition"
            && field(node, "name").is_some_and(|o| key_text(src, o) == "constructor")
            && node.parent().is_some_and(|p| p.kind() == "class_body")
            && container_makes_objects;
        if constructor {
            self.out.symbol_mut(row).constructs = Some(1);
        }
        inner.scope = row;
        inner.container = row;
        if !f.unnamed {
            inner.owner = row;
            self.keep_function(node, row, at.scope);
        }
    }

    /// A declarator of the file's own statement: a function or global variable, or each name a
    /// destructuring binds.
    fn file_declarator(&mut self, node: Node<'t>, inner: &mut Around) {
        let src = self.src;
        let Some(decl) = node.parent() else {
            return;
        };
        let holder = match decl.parent() {
            Some(p)
                if p.kind() == "export_statement"
                    && p.parent().is_some_and(|g| g.kind() != "program") =>
            {
                None
            }
            Some(p) => Some(p.kind()),
            None => None,
        };
        let joined = lone_export(src, decl).filter(|_| holder == Some("program"));
        let exported = holder == Some("export_statement") || joined.is_some();
        let first = match (holder, joined) {
            (Some("export_statement"), _) => decl.parent().unwrap_or(decl),
            (_, Some(keyword)) => keyword,
            _ => decl,
        };
        let of_file = holder == Some("program") || exported || file_var(decl, src);
        let Some(n) = field(node, "name").filter(|_| of_file) else {
            return;
        };
        if n.kind() == "identifier" {
            let value = unwrapped(field(node, "value"));
            let value = exports::exported_too(src, value, &text(src, n)).or(value);
            let function = value.filter(|v| FUNCTION_NODES.contains(&v.kind()));
            let body_start = value
                .filter(|v| v.kind() == "arrow_function")
                .and_then(|v| field(v, "body"))
                .map(start);
            let symbol = ExtractedSymbol {
                kind: if function.is_some() {
                    labels::FUNCTION
                } else {
                    labels::GLOBAL_VARIABLE
                }
                .to_string(),
                qualified_name: text(src, n),
                signature: self.data_signature(decl, body_start),
                doc: doc_of(decl, src),
                start_line: line(first),
                end_line: end_line(function.unwrap_or(decl)),
                body_hash: normalized_hash(node, src),
                exported: u32::from(exported),
                parent: Some(self.module),
                params_json_after_parent: function.map(|f| params_json(f, src)),
                ..Default::default()
            };
            let key = function.map(|f| function_key(start(f)));
            let row = self.out.symbol(symbol, key);
            inner.scope = row;
            inner.owner = row;
            if let Some(f) = function {
                self.made.insert(f.id(), row);
            }
        } else {
            for each in pattern_names(src, Some(n)) {
                let lines = (line(first), end_line(decl));
                let signature = self.data_signature(decl, None);
                self.global_variable(
                    each,
                    signature,
                    doc_of(decl, src),
                    lines,
                    normalized_hash(node, src),
                    exported,
                );
            }
        }
    }

    /// Each name a file-level `for (var x of …)` binds.
    fn file_loop_var(&mut self, node: Node<'t>) {
        let src = self.src;
        let Some(head) = field(node, "kind") else {
            return;
        };
        let left = field(node, "left");
        let written = left.unwrap_or(head);
        for each in pattern_names(src, left) {
            let body_start = field(node, "body").map(start);
            let signature = self.data_signature(node, body_start);
            self.global_variable(
                each,
                signature,
                doc_of(node, src),
                (line(head), end_line(written)),
                normalized_hash(written, src),
                false,
            );
        }
    }

    /// The call of a name the file takes from a module it loads, or of a member of such a module.
    fn loaded_callee(&mut self, callee: Node<'t>, scope: usize) -> Option<ExtractedEdge> {
        let mut edge = if callee.kind() == "identifier" {
            let Taken::Name {
                module,
                name,
                of_file,
            } = self.loads.held_by(callee, &self.types)?
            else {
                return None;
            };
            let local = (Some(text(self.src, callee)), *of_file);
            self.loaded_edge((scope, "calls"), module, name, local, callee)
        } else {
            let (module, property) = Some(callee)
                .filter(|c| c.kind() == "member_expression")
                .and_then(|c| self.module_member(c))?;
            let name = text(self.src, property);
            self.import_member(&module, &name, callee);
            self.loaded_edge((scope, "calls"), &module, &name, (None, false), property)
        };
        edge.call = Some(1);
        edge.external = edge.hint.as_deref().and_then(outside_module);
        Some(edge)
    }

    /// What the member `member` is looked up in when it is called on or read from `object`.
    fn receiver(&self, object: Node<'t>, member: &str) -> WrittenReceiver {
        let src = self.src;
        let written = text(src, object);
        let mut bound = None;
        let mut external = None;
        let mut declared = None;
        // A type that is no class proves no method, so a call on it stays a value's.
        let mut typed = |object| match self.types.type_of(object) {
            Receiver::Type(t) => {
                declared = Some(t);
                Receiver::Unknown
            }
            of => of,
        };
        let name = match object.kind() {
            "this" => {
                let of = this_class(object);
                let own = of.and_then(|c| field(c, "name")).map(|n| text(src, n));
                if let (Some(of), Some(_)) = (of, &own) {
                    bound = Some(if self.class_member(of, member) == Some(Member::Value) {
                        "value"
                    } else {
                        "self"
                    });
                }
                own.unwrap_or(written)
            }
            "identifier" => {
                let of = match typed(object) {
                    // A class a load gives is named by the file as an imported one is.
                    Receiver::Unknown if self.holds_loaded(object) => Receiver::Unbound,
                    of => of,
                };
                let local = local_binding(object, &written, src);
                // What a declaration around the member hides is no member of the import.
                let hidden = of == Receiver::Unbound
                    && self.loads.is_namespace(&written)
                    && (local.is_some() || self.types.hides(object, &written));
                if of == Receiver::Unknown || hidden {
                    bound = Some("value");
                }
                if local.is_none() {
                    external = self.external_mark(&written, Some(member));
                }
                match of {
                    Receiver::Class(c) => c,
                    _ => written,
                }
            }
            _ => match typed(object) {
                Receiver::Class(c) => c,
                _ => written,
            },
        };
        WrittenReceiver {
            name,
            declared,
            bound,
            external,
        }
    }

    /// A member read as a value and not called, `x.f` or `x["f"]`: a `references` edge with the
    /// receiver a call of the member written there has, so that the build proves both alike.
    fn member_read(&mut self, node: Node<'t>, scope: usize) {
        let deleted = node.parent().is_some_and(|p| {
            p.kind() == "unary_expression"
                && field(p, "operator").is_some_and(|o| o.kind() == "delete")
        });
        if deleted || self.loaded_member(scope, VALUE_REFERENCE, node) {
            return;
        }
        if let Some(edge) = self.member_edge(node, scope) {
            self.out.push_edge(edge);
        }
    }

    /// The edge of a member read as a value of anything but a module the file loads; None for a
    /// member no lookup names.
    fn member_edge(&self, node: Node<'t>, scope: usize) -> Option<ExtractedEdge> {
        let src = self.src;
        let object = field(node, "object")?;
        let (name, at, written) = if let Some(property) = field(node, "property") {
            let name = text(src, property);
            let written = self.receiver(object, &name);
            (name, property, written)
        } else {
            // Only the type-based tool looks a string key up, as it alone does for a call.
            let key = field(node, "index").filter(|i| i.kind() == "string")?;
            let written = WrittenReceiver {
                name: text(src, object),
                declared: None,
                bound: Some("value"),
                external: None,
            };
            (inner_text(src, key), key, written)
        };
        // A read of a member the type declares as data is settled by that type.
        let (receiver, bound) = match written.declared {
            Some(declared) => (declared, None),
            None => (written.name, written.bound),
        };
        // `x.constructor` is the class of the object, never the method that constructs it.
        if name == "constructor" {
            return None;
        }
        // A field the class itself declares with no function in it holds data.
        let own_field = object.kind() == "this"
            && this_class(object)
                .and_then(|c| field(c, "body"))
                .is_some_and(|body| self.has_own_field(body, &name));
        if own_field {
            return None;
        }
        Some(ExtractedEdge {
            src: scope,
            kind: VALUE_REFERENCE.to_string(),
            dst_name: name,
            line: line(at),
            hint: Some(member_hint(&receiver)),
            bound: bound.map(str::to_string),
            pos: Some(start(at)),
            external: written.external,
            ..Default::default()
        })
    }

    /// The default value of the parameter or the class's field a callee names, when the file writes
    /// one that is a name or a member: what a call nothing resolves may run.
    fn held_default(&self, callee: Node<'t>, scope: usize) -> Option<HeldDefault> {
        if kind_in(callee.parent(), PREFIX_OPERATORS) {
            return None;
        }
        let (rule, value) = match callee.kind() {
            "identifier" => (PARAMETER_RULE, self.types.parameter_default(callee)?),
            "member_expression" => (MEMBER_RULE, own_field_default(self.src, callee)?),
            _ => return None,
        };
        let value = unwrapped(Some(value))?;
        let value = match value.kind() {
            "identifier" => {
                let name = text(self.src, value);
                let hidden = local_binding(value, &name, self.src).is_none()
                    && self.types.hides(value, &name)
                    && !self.holds_loaded(value);
                (!hidden).then(|| self.name_edge(scope, VALUE_REFERENCE, &name, value))?
            }
            "member_expression" => match self.module_member(value) {
                Some((module, property)) => {
                    let name = text(self.src, property);
                    let of = (scope, VALUE_REFERENCE);
                    self.loaded_edge(of, &module, &name, (None, false), property)
                }
                None => self.member_edge(value, scope)?,
            },
            _ => return None,
        };
        Some(HeldDefault {
            rule: rule.to_string(),
            value,
        })
    }

    /// A call or a `new` (`calls` and `instantiates` edges).
    fn call(&mut self, node: Node<'t>, scope: usize) {
        let src = self.src;
        let callee_node = callee_of(node, self.typed);
        let mut callee: Option<String> = None;
        let mut receiver: Option<String> = None;
        let mut bound: Option<&'static str> = None;
        let mut spec: Option<String> = None;
        let mut external: Option<ExternalLookup> = None;
        if let Some(mut edge) = callee_node.and_then(|c| self.loaded_callee(c, scope)) {
            if node.kind() == "new_expression" {
                edge.kind = "instantiates".to_string();
            }
            edge.line = line(node);
            self.out.push_edge(edge);
            return;
        }
        match callee_node.map(|c| (c, c.kind())) {
            Some((callee_id, "identifier")) => {
                let name = text(src, callee_id);
                let local = local_binding(callee_id, &name, src);
                spec = if local.is_none() {
                    self.alias_source(&name)
                } else {
                    None
                };
                bound = if spec.is_some() {
                    Some("import")
                } else {
                    local.map(Local::bound)
                };
                callee = Some(if local.is_none() {
                    self.target(&name)
                } else {
                    name.clone()
                });
                if let Some(Local::Function(line)) = local {
                    receiver = Some(line.to_string());
                }
                if local.is_none() {
                    external = self.external_mark(&name, None);
                }
            }
            Some((member, "member_expression")) => {
                callee = field(member, "property").map(|p| text(src, p));
                if let Some(object) = field(member, "object") {
                    let name = callee.as_deref().unwrap_or("");
                    let written = self.receiver(object, name);
                    receiver = Some(written.name);
                    bound = written.bound;
                    external = written.external;
                    let name = text(src, object);
                    if object.kind() == "identifier"
                        && name.starts_with(|c: char| c.is_ascii_uppercase())
                        && self.bound_value(object, &name)
                    {
                        self.reference(scope, VALUE_REFERENCE, &name, object);
                    }
                }
            }
            _ => {}
        }
        let name_node = match callee_node.map(|c| (c, c.kind())) {
            Some((c, "identifier")) => Some(c),
            Some((c, "member_expression")) => field(c, "property"),
            _ => None,
        };
        let hint = spec.or_else(|| match (&callee, &receiver) {
            (Some(_), Some(r)) => Some(member_hint(r)),
            _ => None,
        });
        let held = callee_node.and_then(|c| self.held_default(c, scope));
        let has_callee = callee.is_some();
        let dst_name = callee.unwrap_or_else(|| {
            clip(
                &one_line(&text(src, callee_node.unwrap_or(node))),
                CALLEE_TEXT_MAX,
            )
        });
        let kind = if node.kind() == "new_expression" {
            "instantiates"
        } else {
            "calls"
        };
        self.out.push_edge(ExtractedEdge {
            src: scope,
            kind: kind.to_string(),
            dst_name,
            line: line(node),
            hint,
            bound: bound.filter(|_| has_callee).map(str::to_string),
            call: Some(1),
            pos: Some(start(name_node.unwrap_or(node))),
            external,
            held: held.map(Box::new),
            ..Default::default()
        });
    }

    /// The names an export statement gives other files without declaring them (`reexports`).
    fn reexports(&mut self, stmt: Node<'_>) {
        let src = self.src;
        let source = field(stmt, "source");
        let spec = source.and_then(|s| literal_text(src, s));
        if source.is_some() && spec.is_none() {
            return;
        }
        let types_alone = marked_type(src, stmt);
        let parts = named(stmt);
        let namespace = parts.iter().find(|c| c.kind() == "namespace_export");
        if let (Some(spec), Some(namespace)) = (&spec, namespace) {
            let name = named(*namespace)
                .into_iter()
                .find(|c| c.kind() == "identifier")
                .map(|n| text(src, n))
                .filter(|n| !n.is_empty());
            self.re_export(stmt, WHOLE_MODULE, spec, types_alone);
            if let Some(name) = name {
                self.out.export(ExtractedExport::Namespace {
                    name,
                    source: spec.clone(),
                });
            }
            return;
        }
        let clause = parts.iter().find(|c| c.kind() == "export_clause");
        if let (Some(spec), None) = (&spec, clause) {
            if children(stmt).iter().any(|c| c.kind() == "*") {
                self.re_export(stmt, WHOLE_MODULE, spec, types_alone);
                self.out.export(ExtractedExport::Star {
                    source: spec.clone(),
                });
            }
            return;
        }
        if source.is_none() && children(stmt).iter().any(|c| c.kind() == DEFAULT) {
            // A default export names a declaration, or a value the file declares or imports. Any
            // other value, such as an object or a call, has no name another file can reach.
            let declared = field(stmt, "declaration").and_then(|d| field(d, "name"));
            let value = unwrapped(field(stmt, "value")).filter(|v| v.kind() == "identifier");
            if let Some(original) = declared.or(value).map(|n| text(src, n)) {
                self.export_own(DEFAULT.to_string(), original);
            }
            return;
        }
        for s in clause.map(|c| named(*c)).unwrap_or_default() {
            if s.kind() != "export_specifier" {
                continue;
            }
            let Some(original) = field(s, "name").filter(|o| is_exported_name(*o)) else {
                continue;
            };
            let original = text(src, original);
            let name = field(s, "alias").map_or_else(|| original.clone(), |a| text(src, a));
            let type_only = types_alone || marked_type(src, s);
            if let Some(spec) = &spec {
                self.re_export(stmt, &original, spec, type_only);
                self.out.export(ExtractedExport::Name {
                    name,
                    original,
                    source: Some(spec.clone()),
                    target: None,
                });
                continue;
            }
            if let Some((imported, module)) = self.imported.get(&original).cloned() {
                let type_only = type_only || self.type_imports.contains(&original);
                self.re_export(stmt, &imported, &module, type_only);
            }
            self.export_own(name, original);
        }
    }

    /// The edge of an export statement to what it gives from `module` under the name `name` there,
    /// `type_only` when it gives a type alone.
    fn re_export(&mut self, stmt: Node<'_>, name: &str, module: &str, type_only: bool) {
        self.out.push_edge(ExtractedEdge {
            src: self.module,
            kind: RE_EXPORT.to_string(),
            dst_name: name.to_string(),
            line: line(stmt),
            hint: Some(module.to_string()),
            type_only: type_only.then_some(1),
            ..Default::default()
        });
    }

    /// Records that the file exports `original`, a name it imports or declares, as `name`.
    fn export_own(&mut self, name: String, original: String) {
        if let Some((from_name, from_source)) = self.imported.get(&original) {
            self.out.export(ExtractedExport::Name {
                name,
                original: from_name.clone(),
                source: Some(from_source.clone()),
                target: None,
            });
        } else {
            let target = self.file_symbol(&original);
            self.out.export(ExtractedExport::Name {
                name,
                original,
                source: None,
                target,
            });
        }
    }

    /// Records that the file exports the function written at `at` as `name`, when it has a symbol a
    /// reference may name.
    fn export_in_place(&mut self, name: String, at: usize) {
        let Some(row) = self.out.row_of(&function_key(at)) else {
            return;
        };
        if self.out.symbol_mut(row).unnamed != Some(1) {
            self.export_row(name, row);
        }
    }

    /// Records that the file exports the symbol at `row` as `name`.
    fn export_row(&mut self, name: String, row: usize) {
        let original = self.out.symbols()[row].qualified_name.clone();
        self.out.export(ExtractedExport::Name {
            name,
            original,
            source: None,
            target: Some(row),
        });
    }

    /// SQL in a string, read whole across the `+` that joins it, its constants filled in when it
    /// starts like a statement or with a hole.
    fn sql_string(&mut self, node: Node<'t>, scope: usize) {
        let src = self.src;
        let holed = string_pieces(node, src, &mut holes).unwrap_or_else(|| {
            vec![StringPiece {
                written: SQL_HOLE.to_string(),
                filled: SQL_HOLE.to_string(),
                row: u32::try_from(start_point(node).row).unwrap_or(u32::MAX),
            }]
        });
        let written: String = holed.iter().map(|p| p.written.as_str()).collect();
        if !starts_like_statement(&written)
            && !written.trim_start_matches(is_space).starts_with(SQL_HOLE)
        {
            return;
        }
        let marked = self.language_marked.get(&line(node)).copied();
        if marked == Some(false) {
            return;
        }
        let called = marked == Some(true) || goes_to_sql_call(node, src, &self.sql_bound);
        let constants = &self.constants;
        let filled = string_pieces(node, src, &mut |identifier| constants.fill(identifier));
        let pieces = filled.unwrap_or(holed);
        let passed = passed_sql::passed_string(node, self.typed)
            .filter(|_| !called && !pieces_hold_token(&pieces));
        match passed {
            Some(passed) => self.out.passed_string(&passed, |out| {
                sql_in_filled_code(&pieces, scope, true, out);
            }),
            None => sql_in_filled_code(&pieces, scope, called, &mut self.out),
        }
    }

    /// Marks each function that hands a parameter unchanged to a database call.
    fn keep_sql_params(&mut self, root: Node<'t>) {
        for (function, params) in passed_sql::sql_params(root, self.src) {
            if let Some(row) = self.out.row_of(&function_key(function)) {
                self.out.symbol_mut(row).sql_params = Some(params);
            }
        }
    }
}

/// The grammar of one of LANGUAGES.
fn grammar(language: &str) -> Option<Language> {
    match language {
        "typescript" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "javascript" => Some(tree_sitter_javascript::LANGUAGE.into()),
        _ => None,
    }
}

/// The extraction of the file at `rel_path` with text `src`, read as `language` (typescript, tsx
/// or javascript): its definitions, their containers, and the references each makes.
pub fn extract_typescript(language: &str, rel_path: &str, src: &str) -> Result<Extraction, String> {
    let grammar = grammar(language).ok_or_else(|| format!("no language module for {language}"))?;
    let mut parser = tree16::parser(&grammar, rel_path)?;
    let source = Source16::new(src);
    let (tree, text) = if language == "javascript" {
        (tree16::parse(&mut parser, rel_path, &source, &[])?, source)
    } else {
        repair::parse_repaired(&mut parser, rel_path, source)?
    };
    let root = tree.root_node();
    let out = Collector::with_file(slash_file_row(rel_path, src));
    let names = file_names(&text, root);
    let string_constants = scope::file_string_constants(&text, root, &names.imports);
    let mut imported = HashMap::new();
    let mut type_imports = HashSet::new();
    for s in descendants_of_type(root, &["import_specifier"]) {
        if let Some(n) = field(s, "name").filter(|n| is_exported_name(*n))
            && let Some(source) = import_source(&text, s)
        {
            let local = text.text(field(s, "alias").unwrap_or(n));
            let statement = ancestors(s).find(|a| a.kind() == "import_statement");
            if marked_type(&text, s) || statement.is_some_and(|s| marked_type(&text, s)) {
                type_imports.insert(local.clone());
            }
            imported.insert(local, (text.text(n), source));
        }
    }
    for statement in descendants_of_type(root, &["import_statement"]) {
        if let Some(local) = default_import(statement)
            && let Some(source) = field(statement, "source")
        {
            if marked_type(&text, statement) {
                type_imports.insert(text.text(local));
            }
            imported.insert(
                text.text(local),
                (DEFAULT.to_string(), inner_text(&text, source)),
            );
        }
    }
    let typed = language != "javascript";
    let mut types = ReceiverTypes::new(&text, root);
    let loads = Loads::new(&text, root, &types, &names, &imported, typed);
    types.loaded = loads.held_names();
    let mut walk = Walk {
        src: &text,
        typed,
        out,
        module: 0,
        types,
        loads,
        bindings: scope::module_bindings(&text, root),
        constants: Constants::new(&text, string_constants),
        names,
        imported,
        type_imports,
        referenced: HashSet::new(),
        new_keys: Vec::new(),
        referenced_unknown: HashMap::new(),
        unfinished: Vec::new(),
        settings_data: json_imports(&text, root),
        made: HashMap::new(),
        around: HashMap::new(),
        static_modifiers: HashSet::new(),
        sql_bound: sql_bound_names(root, &text),
        language_marked: language_marked_lines(src),
        type_uses: Vec::new(),
        type_rows: HashMap::new(),
        types_below: HashSet::new(),
        types_written: HashMap::new(),
        rows_by_name: HashMap::new(),
        rows_named: 0,
        classes: classes_by_place(&text, root),
        function_values: FunctionValues::default(),
        field_uses: Vec::new(),
        namespace_fields: NamespaceFields::default(),
        field_types: FieldTypes::default(),
        merged_names: HashMap::new(),
        has_namespace: !descendants_of_type(root, &["internal_module", "module"]).is_empty(),
    };
    let top = Around {
        scope: 0,
        cls: None,
        container: 0,
        owner: 0,
        written_type: None,
    };
    walk.visit(root, &top);
    walk.write_type_uses(root);
    walk.write_field_uses();
    walk.keep_sql_params(root);
    let own_exports = exports::own_exports(&text, root, rel_path, &walk.bindings, &walk.loads);
    let in_place = own_exports.iter().filter_map(|(_, own)| match own {
        exports::Own::Function(at) => Some(*at),
        _ => None,
    });
    walk.write_function_values(&in_place.collect());
    for (name, own) in own_exports {
        match own {
            exports::Own::Name(original) => walk.export_own(name, original),
            exports::Own::Function(at) => walk.export_in_place(name, at),
            exports::Own::Type(node) => {
                if let Some(&row) = walk.type_rows.get(&node) {
                    walk.export_row(name, row);
                }
            }
            exports::Own::Module(original, source) => walk.out.export(ExtractedExport::Held {
                name,
                original,
                source,
            }),
        }
    }
    let constants = walk.loads.constants(root, &walk.types);
    let unfinished = walk.unfinished;
    let mut extraction = walk.out.finish();
    extraction.unfinished = unfinished;
    // Kept only under a name another file can import.
    let exported: HashSet<&String> = extraction
        .exports
        .iter()
        .filter_map(|e| match e {
            ExtractedExport::Name {
                original,
                source: None,
                ..
            } => Some(original),
            _ => None,
        })
        .collect();
    extraction.constants = constants
        .into_iter()
        .filter(|(name, _)| exported.contains(name))
        .map(|(name, value)| PathConstant { name, value })
        .collect();
    Ok(extraction)
}

/// Whether `node` declares a type that hides a class of its name, or a class (`classNamed`'s test).
fn declares_type(node: Node<'_>) -> bool {
    CLASS_DECLARATIONS.contains(&node.kind()) || TYPE_DECLARATIONS.contains(&node.kind())
}

#[cfg(test)]
mod tests;
