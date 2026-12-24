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
    ImportAnswer, Imported, Knowledge, declares_nothing, export_knowledge, import_knowledge,
    parse_knowledge, refusal_in_new_graph,
};
use code_graph_read::{Graph, js_json};
use rusqlite::TransactionBehavior;
use serde::Serialize;
use serde_json::json;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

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
    let out = values.text("out").map(|out| repo::resolve(cwd, out));
    if let Some(out) = &out
        && is_graph_file(Path::new(out), Path::new(&file))
    {
        return Err(Fail::Failure(format!(
            "{out} was left as it is: it is the code graph of {top}, or a file SQLite keeps beside it, and an export would replace what it holds; name another file"
        )));
    }
    let (text, is_empty) = exported(&file, &top, name_repo)
        .map_err(|fail| fail.with_damage_advice(&file, &top, name_repo))?;
    let Some(out) = out else {
        // The line end is written by the caller, so the output is the file `--out` writes.
        return Ok(vec![text.trim_end_matches('\n').to_string()]);
    };
    if is_empty && Path::new(&out).is_file() {
        return Err(Fail::Failure(format!(
            "{out} was left as it is: the graph of {top} declares no area, concept or database, so an export would replace that file with one that holds nothing; name another file, or remove that one first"
        )));
    }
    replace_file(Path::new(&out), &text).map_err(|error| {
        Fail::Failure(format!(
            "could not write {out}, which is left as it was: {error}"
        ))
    })?;
    Ok(vec![if values.flag("json") {
        json_text(&json!({ "repo": top, "file": out }))?
    } else {
        format!("Exported the declared areas, concepts and databases of {top} to {out}.")
    }])
}

/// What the graph in `file` declares, as the text of an export, and whether that is nothing.
fn exported(file: &str, top: &str, name_repo: bool) -> Result<(String, bool), Fail> {
    let failure = |error: rusqlite::Error| Fail::Failure(format!("{file}: {error}"));
    let mut graph = Graph::open(file)?;
    repo::refuse_other_schema(&mut graph, file, top, "HEAD", name_repo).map_err(Fail::Failure)?;
    graph.begin_reading()?;
    let db = graph.connection();
    let text = export_knowledge(db).map_err(failure)?;
    Ok((text, declares_nothing(db).map_err(failure)?))
}

/// The file a write to `path` reaches through its symlinks, there or not yet.
fn link_target(path: &Path) -> PathBuf {
    /// As many links as Linux follows; a longer chain is a loop, which the write then fails on.
    const LINKS_MAX: usize = 40;
    let mut target = path.to_path_buf();
    for _ in 0..LINKS_MAX {
        let Ok(next) = fs::read_link(&target) else {
            break;
        };
        // A relative link is read against the folder it is in.
        target = target.parent().unwrap_or(Path::new("/")).join(next);
    }
    target
}

/// Whether a write to `out` reaches the graph file `graph`, which is there, or one of the files
/// SQLite keeps beside it, there or not yet.
fn is_graph_file(out: &Path, graph: &Path) -> bool {
    // SQLite names them after the file a symlink leads to.
    let Ok(graph) = fs::canonicalize(graph) else {
        return false;
    };
    let (Some(folder), Some(name)) = (graph.parent(), graph.file_name()) else {
        return false;
    };
    let name = name.to_string_lossy();
    let beside = ["-wal", "-shm", "-journal"].map(|suffix| format!("{name}{suffix}"));
    if same_file(out, &graph) || beside.iter().any(|side| same_file(out, &folder.join(side))) {
        return true;
    }
    // A file that is not there yet has only its folder and its name to compare.
    let target = link_target(out);
    let (Some(target_folder), Some(target_name)) = (target.parent(), target.file_name()) else {
        return false;
    };
    if !same_file(target_folder, folder) {
        return false;
    }
    let target_name = target_name.to_string_lossy();
    let ignores_case = same_file(&folder.join(name.to_ascii_uppercase()), &graph);
    beside.iter().any(|side| {
        *side == target_name || (ignores_case && side.eq_ignore_ascii_case(&target_name))
    })
}

/// Whether both paths lead to one file or folder that is there, by its device and inode.
#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => false,
    }
}

/// Whether both paths lead to one file or folder that is there, by its resolved path, which has the
/// letter case on the disk: stable Rust reads no file id here. A hard link counts as another file,
/// which costs the graph nothing, as `replace_file` gives that name a new file and leaves the old.
#[cfg(not(unix))]
fn same_file(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Writes `text` to `path` whole or not at all: to a new file beside it, which then takes its name,
/// so any failure leaves the file there with its old bytes. A symlink is followed and stays, and the
/// file keeps its permissions. A pipe or a device holds no old bytes and is written as it is.
fn replace_file(path: &Path, text: &str) -> io::Result<()> {
    let permissions = match fs::metadata(path) {
        Ok(there) if !there.is_file() => return fs::write(path, text),
        Ok(there) => {
            // A file its owner made read-only is refused, as a write to it would be.
            OpenOptions::new().write(true).open(path)?;
            Some(there.permissions())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let target = link_target(path);
    let beside = target.with_file_name(format!(".code-graph-export-{}.tmp", std::process::id()));
    let mut new = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&beside)?;
    let written = fill(&mut new, text, permissions);
    // Closed before it is renamed, which Windows needs.
    drop(new);
    written
        .and_then(|()| fs::rename(&beside, &target))
        .inspect_err(|_| {
            let _ = fs::remove_file(&beside);
        })
}

/// Writes `text` to the new file `file` through to the disk, and gives it `permissions`.
fn fill(file: &mut File, text: &str, permissions: Option<fs::Permissions>) -> io::Result<()> {
    file.write_all(text.as_bytes())?;
    if let Some(permissions) = permissions {
        file.set_permissions(permissions)?;
    }
    file.sync_all()
}

fn import(file: &str, values: &Parsed, cwd: &Path) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let top = repo::repo_top(cwd, values.text("repo")).map_err(Fail::Failure)?;
    let from = repo::resolve(cwd, file);
    let text = fs::read_to_string(&from)
        .map_err(|error| Fail::Failure(format!("could not read {from}: {error}")))?;
    let refused =
        |reason: String| Fail::Failure(format!("nothing was imported from {from}: {reason}"));
    // Before the graph is opened, which makes one where there is none.
    let knowledge = parse_knowledge(&text).map_err(refused)?;
    let graph = repo::graph_file(&top);
    if !Path::new(&graph).exists()
        && let Some(reason) = refusal_in_new_graph(&knowledge)
    {
        return Err(refused(reason));
    }
    let imported = import_into(&graph, &top, &knowledge, &refused)
        .map_err(|fail| fail.with_damage_advice(&graph, &top, name_repo))?;
    if values.flag("json") {
        return Ok(vec![json_text(&imported)?]);
    }
    let index = repo::index_command_text(&top, "HEAD", name_repo);
    Ok(vec![import_lines(&imported, &from, &index).join("\n")])
}

/// Writes `knowledge` into the graph file `graph` of the repo `top`, made when there is none, in one
/// transaction; `refused` words a failure after which nothing was written.
fn import_into(
    graph: &str,
    top: &str,
    knowledge: &Knowledge,
    refused: &impl Fn(String) -> Fail,
) -> Result<Imported, Fail> {
    let mut db = open_graph_db(Path::new(graph), repo::PROGRAM).map_err(Fail::Failure)?;
    ignore_graph_folder(graph).map_err(Fail::Failure)?;
    let failure = |error: rusqlite::Error| refused(error.to_string());
    let writing = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let answer = import_knowledge(&writing, &actor(), knowledge, |commit: &str| {
        lazy_commit_reader(top, commit)
    })
    .map_err(|error| refused(error.to_string()))?;
    let imported = match answer {
        ImportAnswer::Imported(imported) => imported,
        ImportAnswer::Refused { reason } => return Err(refused(reason)),
    };
    writing.commit().map_err(failure)?;
    Ok(imported)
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
