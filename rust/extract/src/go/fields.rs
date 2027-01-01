//! The fields a Go file reads and writes ("Selectors", "Composite literals"): each access with the type
//! it is looked up in, when the file's own text proves one, which the package's files then follow.
use tree_sitter::Node;

use super::{Go, reads, receiver_base, top_around};
use crate::contract::{ExtractedEdge, PACKAGE_NAME, PACKAGE_UNPROVEN};
use crate::kit::member_hint;
use crate::tree16::{Source16, named, start, start_line};

const FIELD_READ: &str = "reads_field";
const FIELD_WRITE: &str = "writes_field";

/// A type's name as the file writes it, `T`, or `pkg.T` with its package's name.
type TypeName = (Option<String>, String);

/// The name a type is written by, less its type arguments; None for a type with no name.
fn type_name(mut t: Node<'_>, src: &Source16) -> Option<TypeName> {
    if t.kind() == "generic_type" {
        t = t.child_by_field_name("type")?;
    }
    match t.kind() {
        "type_identifier" => Some((None, src.text(t))),
        "qualified_type" => Some((
            Some(src.text(t.child_by_field_name("package")?)),
            src.text(t.child_by_field_name("name")?),
        )),
        _ => None,
    }
}

/// The types a type at package level promotes the fields of ("Struct types"), as its file names them:
/// those a struct embeds. '' for what no lookup follows: a syntax error, what an interface embeds, and
/// the other type a type is declared as. None when there is none.
pub fn embedded(spec: Node<'_>, shape: Option<Node<'_>>, src: &Source16) -> Option<Vec<String>> {
    let shape = shape?;
    let parts = || named(shape).into_iter();
    let unknown = || vec![String::new()];
    let found = match shape.kind() {
        _ if spec.has_error() => unknown(),
        "struct_type" => parts()
            .flat_map(named)
            .filter(|f| f.kind() == "field_declaration" && f.child_by_field_name("name").is_none())
            .map(|f| {
                let written = f
                    .child_by_field_name("type")
                    .and_then(|t| type_name(t, src));
                match written {
                    Some((Some(package), name)) => format!("{package}.{name}"),
                    Some((None, name)) => name,
                    None => String::new(),
                }
            })
            .collect(),
        "interface_type" => {
            let is_known = |c: Node<'_>| matches!(c.kind(), "method_elem" | "comment");
            if parts().all(is_known) {
                Vec::new()
            } else {
                unknown()
            }
        }
        "map_type" | "slice_type" | "array_type" | "function_type" | "channel_type" => Vec::new(),
        _ => unknown(),
    };
    (!found.is_empty()).then_some(found)
}

/// The value a selector selects from, past parentheses and what a pointer points to: `c` in `(*c).x`.
fn selected_from(selector: Node<'_>) -> Option<Node<'_>> {
    let mut at = selector.child_by_field_name("operand")?;
    loop {
        at = match at.kind() {
            "parenthesized_expression" => named(at).first().copied()?,
            "unary_expression" if at.child(0).is_some_and(|o| o.kind() == "*") => {
                at.child_by_field_name("operand")?
            }
            _ => return Some(at),
        };
    }
}

impl Go<'_> {
    /// `v.x`, read or written: the field `x` of the type of `v`, which the file proves for a method's
    /// receiver alone. What `v.x()` calls is a call, and `pkg.X` is no field.
    pub(super) fn field_access(&mut self, node: Node<'_>, scope: usize) {
        let (Some(on), Some(field)) = (
            node.child_by_field_name("operand"),
            node.child_by_field_name("field"),
        ) else {
            return;
        };
        if self.callees.contains(&node.id()) {
            return;
        }
        let (qualifier, name) = (self.text(on), self.text(field));
        if on.kind() == "identifier" && self.is_qualified(node, &qualifier, &name) {
            return;
        }
        let kind = if reads::is_written(node) {
            FIELD_WRITE
        } else {
            FIELD_READ
        };
        let of = selected_from(node).and_then(|on| self.receiver_type(on));
        self.field_edge(field, scope, kind, of.map(|t| (None, t)), &qualifier);
    }

    /// The `x` of `T{x: v}`: a field of `T` written, where `T` is a struct. A key that the literal's own
    /// text shows to be a map's, or an element's index, names none.
    pub(super) fn field_key(&mut self, node: Node<'_>, scope: usize) {
        let key = node.child_by_field_name("key");
        let key = key.and_then(|k| named(k).first().copied());
        let Some(key) = key.filter(|k| k.kind() == "identifier" && reads::may_be_read(*k)) else {
            return;
        };
        let literal = node.parent().and_then(|value| value.parent());
        let written = literal
            .filter(|l| l.kind() == "composite_literal")
            .and_then(|l| l.child_by_field_name("type"));
        let of = written.and_then(|t| type_name(t, self.src));
        let of = of.filter(|(package, name)| match package {
            Some(package) => self.is_qualified(node, package, name),
            None => {
                self.bound_at(node, name).is_none()
                    && (self.types.contains_key(name)
                        || !self.declares(name) && self.is_of_package(node, name))
            }
        });
        self.field_edge(key, scope, FIELD_WRITE, of, "");
    }

    /// The type a method's receiver has, where `on` is a use of its name that no nearer name hides.
    fn receiver_type(&mut self, on: Node<'_>) -> Option<String> {
        let method = top_around(on);
        if on.kind() != "identifier" || method.kind() != "method_declaration" || method.has_error()
        {
            return None;
        }
        let name = self.text(on);
        let receiver = method.child_by_field_name("receiver")?;
        let parameter = named(receiver)
            .into_iter()
            .find(|c| c.kind() == "parameter_declaration")?;
        let own = parameter.child_by_field_name("name")?;
        let body = method.child_by_field_name("body")?;
        // The names of the receiver and of the parameters are in scope over the body as a whole, and
        // no two of them are one name; any other starts later.
        let nearest = self.bound_at(on, &name)?.scope.start;
        (self.text(own) == name && nearest == body.start_byte())
            .then(|| receiver_base(method).map(|t| self.text(t)))?
    }

    /// The edge of an access of the field that `node` names, of the type `of` when the file proves it;
    /// Go's type checker alone answers any other.
    fn field_edge(
        &mut self,
        node: Node<'_>,
        scope: usize,
        kind: &str,
        of: Option<TypeName>,
        on: &str,
    ) {
        let bound = if of.is_some() {
            PACKAGE_NAME
        } else {
            PACKAGE_UNPROVEN
        };
        let (hint, key) = match of {
            Some((package, name)) => (package, Some(vec![name])),
            None => ((!on.is_empty()).then(|| member_hint(on)), None),
        };
        self.out.push_edge(ExtractedEdge {
            src: scope,
            kind: kind.to_string(),
            dst_name: self.text(node),
            line: start_line(node),
            hint,
            bound: Some(bound.to_string()),
            key,
            pos: Some(start(node)),
            ..Default::default()
        });
    }
}
