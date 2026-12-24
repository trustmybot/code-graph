//! `knowledge export` and `knowledge import`: what people and agents declared in the graph, written
//! to a file and read back from one (`code_graph_knowledge::transfer`).
use crate::args::{self, Parsed, text};
use crate::build_setup::ignore_graph_folder;
use crate::commands::{Fail, Out};
use crate::declare::actor;
use crate::repo;
use crate::usage;
use code_graph_build::database::open_graph_db;
use code_graph_build::git_source::lazy_commit_reader;
use code_graph_knowledge::transfer::{
    ImportAnswer, Imported, export_knowledge, import_knowledge, parse_knowledge,
};
use code_graph_read::{Graph, js_json};
use rusqlite::TransactionBehavior;
use serde::Serialize;
use serde_json::json;
use std::path::Path;

/// `code-graph knowledge export` and `code-graph knowledge import`.
pub fn knowledge(args: &[String], cwd: &Path) -> Result<Out, Fail> {
    let values = args::parse(args, &[text("out")]).map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(vec![usage::KNOWLEDGE_USAGE.to_string()]);
    }
    let words: Vec<&str> = values.positionals.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["export"] => export(&values, cwd),
        ["import", file] if values.text("out").is_none() => import(file, &values, cwd),
        ["import", _] => Err(Fail::Usage("import takes no --out".into())),
        ["import", ..] => Err(Fail::Usage("import takes one file".into())),
        ["export", ..] => Err(Fail::Usage(
            "export takes no arguments; name the file with --out".into(),
        )),
        _ => Err(Fail::Usage("knowledge needs export or import".into())),
    }
}

fn json_text(value: &impl Serialize) -> Result<String, Fail> {
    let value = serde_json::to_value(value).map_err(|e| Fail::Failure(e.to_string()))?;
    Ok(js_json::stringify_indented(&value, "  "))
}

fn export(values: &Parsed, cwd: &Path) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let top = repo::repo_top(cwd, values.text("repo")).map_err(Fail::Failure)?;
    let file = repo::graph_file(&top);
    if !Path::new(&file).exists() {
        return Err(Fail::Failure(format!(
            "no code graph of {top} yet, so nothing is declared in one; {} builds it",
            repo::index_command_text(&top, "HEAD", name_repo)
        )));
    }
    let mut graph = Graph::open(&file)?;
    repo::refuse_other_schema(&mut graph, &file, &top, "HEAD", name_repo).map_err(Fail::Failure)?;
    graph.begin_reading()?;
    let text = export_knowledge(graph.connection())
        .map_err(|error| Fail::Failure(format!("{file}: {error}")))?;
    let Some(out) = values.text("out") else {
        // The line end is written by the caller, so the output is the file `--out` writes.
        return Ok(vec![text.trim_end_matches('\n').to_string()]);
    };
    let out = repo::resolve(cwd, out);
    std::fs::write(&out, &text)
        .map_err(|error| Fail::Failure(format!("could not write {out}: {error}")))?;
    Ok(vec![if values.flag("json") {
        json_text(&json!({ "repo": top, "file": out }))?
    } else {
        format!("Exported the declared areas, concepts and databases of {top} to {out}.")
    }])
}

fn import(file: &str, values: &Parsed, cwd: &Path) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let top = repo::repo_top(cwd, values.text("repo")).map_err(Fail::Failure)?;
    let from = repo::resolve(cwd, file);
    let text = std::fs::read_to_string(&from)
        .map_err(|error| Fail::Failure(format!("could not read {from}: {error}")))?;
    let refused =
        |reason: String| Fail::Failure(format!("nothing was imported from {from}: {reason}"));
    // Before the graph is opened, which makes one where there is none.
    let knowledge = parse_knowledge(&text).map_err(refused)?;
    let graph = repo::graph_file(&top);
    let mut db = open_graph_db(Path::new(&graph), repo::PROGRAM).map_err(Fail::Failure)?;
    ignore_graph_folder(&graph).map_err(Fail::Failure)?;
    let failure = |error: rusqlite::Error| refused(error.to_string());
    let writing = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let answer = import_knowledge(&writing, &actor(), &knowledge, |commit: &str| {
        lazy_commit_reader(&top, commit)
    })
    .map_err(|error| refused(error.to_string()))?;
    let imported = match answer {
        ImportAnswer::Imported(imported) => imported,
        ImportAnswer::Refused { reason } => return Err(refused(reason)),
    };
    writing.commit().map_err(failure)?;
    if values.flag("json") {
        return Ok(vec![json_text(&imported)?]);
    }
    let index = repo::index_command_text(&top, "HEAD", name_repo);
    Ok(vec![import_lines(&imported, &from, &index).join("\n")])
}

fn counted(count: usize, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}

/// What an import says: how much it wrote, what that was checked against, and each entry kept with
/// something it names gone.
fn import_lines(imported: &Imported, from: &str, index: &str) -> Vec<String> {
    let mut lines = vec![format!(
        "Imported {}, {} and {} from {from}.",
        counted(imported.areas, "area"),
        counted(imported.concepts, "concept"),
        counted(imported.databases, "database")
    )];
    let Some(checked) = &imported.checked else {
        lines.push(format!(
            "No layer is built yet, so they are not checked against the code: the next {index} checks them."
        ));
        return lines;
    };
    let commit: String = checked.commit.chars().take(12).collect();
    let against = format!("Checked against {} at {commit}", checked.layer);
    if imported.problems.is_empty() {
        lines.push(format!("{against}: everything they name is there."));
        return lines;
    }
    lines.push(format!(
        "{against}. Kept, but to look at ({}):",
        imported.problems.len()
    ));
    for problem in &imported.problems {
        lines.push(format!(
            "  {} {}: {}",
            problem.kind, problem.name, problem.reason
        ));
    }
    lines
}
