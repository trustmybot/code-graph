//! `.env` files (Linguist's "Dotenv"), as src/languages/settings/dotenv.ts reads them through
//! tree-sitter's bash grammar: each name the file assigns at its top, as `KEY=value` or
//! `export KEY=value`, is a key. A line bash does not read as an assignment is none.
use tree_sitter::Node;

use super::keys::SettingKey;
use crate::tree::{named, parse, start_line, text};

/// The assignments a statement at the file's top makes: its own, those of a line of several, and
/// those of an `export`.
fn assignments<'t>(statement: Node<'t>, src: &str) -> Vec<Node<'t>> {
    let exports = statement.kind() == "declaration_command"
        && statement
            .child(0)
            .is_some_and(|first| text(first, src) == "export");
    match statement.kind() {
        "variable_assignment" => vec![statement],
        "variable_assignments" => named_assignments(statement),
        _ if exports => named_assignments(statement),
        _ => Vec::new(),
    }
}

fn named_assignments(statement: Node<'_>) -> Vec<Node<'_>> {
    named(statement)
        .into_iter()
        .filter(|child| child.kind() == "variable_assignment")
        .collect()
}

pub fn keys(rel_path: &str, src: &str) -> Result<Vec<SettingKey>, String> {
    let tree = parse(tree_sitter_bash::LANGUAGE.into(), rel_path, src)?;
    Ok(named(tree.root_node())
        .into_iter()
        .flat_map(|statement| assignments(statement, src))
        .filter_map(|assignment| {
            let name = assignment.child_by_field_name("name")?;
            Some(SettingKey {
                path: vec![text(name, src).to_string()],
                line: start_line(assignment),
            })
        })
        .collect())
}
