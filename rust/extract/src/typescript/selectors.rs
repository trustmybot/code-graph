//! Markup in JSX that names a selector (CODE_GRAPH.md, "Markup that names a selector"): the classes
//! a `className` or `class` attribute writes as text and the name an `id` attribute does, and the
//! imports that bind no name, which say what stylesheets a file loads.
use tree_sitter::Node;

use super::{VALUE_WRAPPERS, field, literal_text, named, text, unwrapped};
use crate::tree16::Source16;

/// The attributes whose value is a list of classes.
const CLASS_ATTRIBUTES: [&str; 2] = ["className", "class"];
/// The mark of a selector that selects by a class.
const CLASS_MARK: char = '.';
/// The operators whose right side is the value when the left side allows it, and whose left side
/// is the value otherwise.
const EITHER_SIDE: [&str; 2] = ["||", "??"];

/// One name an attribute writes: with its selector's mark, the name the file binds the stylesheet
/// it is read from under (`styles` of `styles.card`), and where it is written.
pub(super) struct SelectorUse<'t> {
    pub name: String,
    pub local: Option<String>,
    /// Whether it is an object's key, which the call it is passed to may take for an option.
    pub key: bool,
    pub at: Node<'t>,
}

/// Whether `attribute` is written on an element of the page, `<div>`, not on a component, whose
/// `id` is its own property.
fn on_page_element(src: &Source16, attribute: Node<'_>) -> bool {
    attribute
        .parent()
        .and_then(|element| field(element, "name"))
        .is_some_and(|tag| {
            tag.kind() == "identifier" && text(src, tag).starts_with(|c: char| c.is_lowercase())
        })
}

/// Where in an attribute's value an expression is, which says whether the keys of an object there
/// may be classes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    /// The value itself: an object there is no list of classes.
    Value,
    /// An item of an array there, outside any call.
    Item,
    /// An argument of a call there, `clsx({ active: on })`, or an item of an array in one.
    Argument,
    /// An argument of a call in a call's argument, `clsx(button({ active }))`: on the repos measured
    /// its keys are the inner call's options (CODE_GRAPH.md).
    Inner,
}

impl Place {
    fn in_array(self) -> Self {
        if self == Self::Value {
            Self::Item
        } else {
            self
        }
    }

    fn in_call(self) -> Self {
        match self {
            Self::Value | Self::Item => Self::Argument,
            Self::Argument | Self::Inner => Self::Inner,
        }
    }

    fn keys_may_be_classes(self) -> bool {
        matches!(self, Self::Item | Self::Argument)
    }
}

/// The kinds of a value that is no condition: an object's key with one is an option with that value.
const NO_CONDITIONS: [&str; 8] = [
    "string",
    "template_string",
    "number",
    "object",
    "array",
    "arrow_function",
    "function_expression",
    "class",
];

/// Whether the value of an object's key can be a condition.
fn may_be_condition(value: Node<'_>) -> bool {
    let Some(value) = unwrapped(Some(value)) else {
        return false;
    };
    if value.kind() == "ternary_expression" {
        return ["consequence", "alternative"]
            .iter()
            .any(|branch| field(value, branch).is_some_and(may_be_condition));
    }
    !NO_CONDITIONS.contains(&value.kind())
}

/// The classes the keys of `object` may name, and the members of a name its computed keys read,
/// `[styles.card]: on`.
fn keys<'t>(src: &Source16, object: Node<'t>, out: &mut Vec<SelectorUse<'t>>) {
    for pair in named(object) {
        // `{ active }` is `{ active: active }`.
        let (key, value) = if pair.kind() == "shorthand_property_identifier" {
            (pair, None)
        } else if let (Some(key), Some(value)) = (field(pair, "key"), field(pair, "value")) {
            (key, Some(value))
        } else {
            continue;
        };
        if key.kind() == "computed_property_name" {
            out.extend(key.named_child(0).and_then(|inner| member(src, inner)));
            continue;
        }
        let name = if key.kind() == "string" {
            literal_text(src, key)
        } else {
            (key.kind() != "number").then(|| text(src, key))
        };
        if let Some(name) = name.filter(|_| value.is_none_or(may_be_condition)) {
            out.extend(name.split_ascii_whitespace().map(|class| SelectorUse {
                name: format!(".{class}"),
                local: None,
                key: true,
                at: key,
            }));
        }
    }
}

/// The class a member of a name reads, `styles.card` or `styles["card"]`.
fn member<'t>(src: &Source16, node: Node<'t>) -> Option<SelectorUse<'t>> {
    let object = field(node, "object").filter(|o| o.kind() == "identifier")?;
    let member = match node.kind() {
        "member_expression" => field(node, "property")
            .filter(|p| p.kind() == "property_identifier")
            .map(|p| text(src, p)),
        "subscript_expression" => field(node, "index").and_then(|i| literal_text(src, i)),
        _ => None,
    };
    member.filter(|m| !m.is_empty()).map(|member| SelectorUse {
        name: format!(".{member}"),
        local: Some(text(src, object)),
        key: false,
        at: node,
    })
}

/// The names the value `node` can give, when text of the file says them: a string, a template with
/// no substitution, each branch of a conditional, each argument of a call, and, for classes, each
/// item of an array, a key of an object whose `place` is a list of classes, and a member of a name,
/// `styles.card` or `styles["card"]`. Anything else is computed and gives none.
fn written<'t>(
    src: &Source16,
    node: Node<'t>,
    mark: char,
    place: Place,
    out: &mut Vec<SelectorUse<'t>>,
) {
    let kind = node.kind();
    if let Some(value) = literal_text(src, node) {
        let mut words = value.split_ascii_whitespace();
        let names: Vec<&str> = match (mark, words.next(), words.next()) {
            // An id holds no blank: a value with one names no element a `#` selector finds.
            ('#', Some(id), None) => vec![id],
            ('#', ..) => Vec::new(),
            _ => value.split_ascii_whitespace().collect(),
        };
        out.extend(names.into_iter().map(|name| SelectorUse {
            name: format!("{mark}{name}"),
            local: None,
            key: false,
            at: node,
        }));
    } else if kind == "jsx_expression" || VALUE_WRAPPERS.contains(&kind) {
        if let Some(inner) = node.named_child(0) {
            written(src, inner, mark, place, out);
        }
    } else if kind == "ternary_expression" {
        for branch in ["consequence", "alternative"] {
            if let Some(value) = field(node, branch) {
                written(src, value, mark, place, out);
            }
        }
    } else if kind == "binary_expression" {
        let operator = field(node, "operator").map(|o| text(src, o));
        let operator = operator.as_deref().unwrap_or_default();
        if EITHER_SIDE.contains(&operator)
            && let Some(left) = field(node, "left")
        {
            written(src, left, mark, place, out);
        }
        if (operator == "&&" || EITHER_SIDE.contains(&operator))
            && let Some(right) = field(node, "right")
        {
            written(src, right, mark, place, out);
        }
    } else if kind == "call_expression" {
        for argument in field(node, "arguments").map(named).unwrap_or_default() {
            written(src, argument, mark, place.in_call(), out);
        }
    } else if mark == CLASS_MARK {
        match kind {
            "array" => {
                for item in named(node) {
                    written(src, item, mark, place.in_array(), out);
                }
            }
            "object" if place.keys_may_be_classes() => keys(src, node, out),
            _ => out.extend(member(src, node)),
        }
    }
}

/// The names the JSX attribute `attribute` writes for a selector to select by.
pub(super) fn selector_uses<'t>(src: &Source16, attribute: Node<'t>) -> Vec<SelectorUse<'t>> {
    let parts = named(attribute);
    let mut out = Vec::new();
    let (Some(name), Some(&value)) = (parts.first(), parts.get(1)) else {
        return out;
    };
    let name = text(src, *name);
    let mark = if CLASS_ATTRIBUTES.contains(&name.as_str()) {
        CLASS_MARK
    } else if name == "id" && on_page_element(src, attribute) {
        '#'
    } else {
        return out;
    };
    written(src, value, mark, Place::Value, &mut out);
    out
}

/// Whether the import `statement` binds no name, `import "./site.css"`: it only loads the module.
pub(super) fn binds_nothing(statement: Node<'_>) -> bool {
    !named(statement).iter().any(|c| c.kind() == "import_clause")
}

#[cfg(test)]
mod tests {
    use crate::typescript::extract_typescript;

    /// Each use of a selector in `src`, and each import that binds no name: the symbol it is
    /// written in, the name, the name its stylesheet is bound under, and its line.
    fn uses(language: &str, src: &str) -> Vec<String> {
        let out = extract_typescript(language, "src/a.tsx", src).expect("an extraction");
        out.edges
            .iter()
            .filter(|e| e.kind == "uses_selector" || e.kind == "imports_unbound")
            .map(|e| {
                let owner = &out.symbols[e.src].qualified_name;
                let through = e.local.as_deref().or(e.hint.as_deref()).unwrap_or("-");
                format!("{owner} {} {through} {}", e.dst_name, e.line)
            })
            .collect()
    }

    #[test]
    fn a_class_name_and_an_id_written_as_text_are_uses_from_the_symbol_around_them() {
        let src = "export function Card() {\n  return <div className=\"card  wide\" id=\"main\">\n    <p class='note' className={`lead`} />\n  </div>;\n}\nexport const Row = () => <tr className=\"card\" />;\n";
        assert_eq!(
            uses("tsx", src),
            [
                "Card .card - 2",
                "Card .wide - 2",
                "Card #main - 2",
                "Card .note - 3",
                "Card .lead - 3",
                "Row .card - 6"
            ]
        );
        assert_eq!(
            uses(
                "javascript",
                "function Page() { return <main id='top' className='page' />; }\n"
            ),
            ["Page #top - 1", "Page .page - 1"]
        );
    }

    #[test]
    fn a_call_s_arguments_and_a_conditional_s_branches_give_their_text() {
        let src = "function Card({ on, kind }) {\n  return <div className={join('card', on && 'lit', on ? 'open' : \"shut\", kind || 'plain', (kind ?? 'bare') as string)}>\n    <p className={on ? 'yes' : kind} />\n  </div>;\n}\n";
        assert_eq!(
            uses("tsx", src),
            [
                "Card .card - 2",
                "Card .lit - 2",
                "Card .open - 2",
                "Card .shut - 2",
                "Card .plain - 2",
                "Card .bare - 2",
                "Card .yes - 3"
            ]
        );
    }

    #[test]
    fn a_computed_name_is_no_use() {
        let src = "function Card({ kind, names }) {\n  return <div className={kind} id={`row-${kind}`}>\n    <p className={`card-${kind}`} id={kind} />\n    <p className={'card-' + kind} {...names} />\n    <p className={names.join(' ')} data-class=\"other\" title=\"card\" />\n  </div>;\n}\n";
        assert_eq!(uses("tsx", src), Vec::<String>::new());
    }

    #[test]
    fn an_id_is_read_on_an_element_of_the_page_only_and_holds_no_blank() {
        let src = "function Page() {\n  return <Tab id=\"first\" className=\"tab\"><i id=\"a b\" /><b id=\"bold\" /><ui.Box id=\"box\" /></Tab>;\n}\n";
        assert_eq!(uses("tsx", src), ["Page .tab - 2", "Page #bold - 2"]);
    }

    #[test]
    fn a_member_of_a_name_is_a_use_through_that_name() {
        let src = "import styles from './card.module.css';\nimport './site.css';\nimport type { T } from './t';\nfunction Card() {\n  return <div className={join(styles.card, styles['card-wide'], styles[kind])} id={styles.main} />;\n}\n";
        assert_eq!(
            uses("tsx", src),
            [
                "src/a.tsx ./site.css ./site.css 2",
                "Card .card styles 5",
                "Card .card-wide styles 5"
            ]
        );
    }
}
