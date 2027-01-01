//! `knowledge export` and `knowledge import`: what people and agents declared in the graph, written
//! to a file and read back from one (`code_graph_knowledge::transfer`).
use crate::args::{self, Parsed, text};
use crate::build_setup::ignore_graph_folder;
use crate::commands::{Fail, Out};
use crate::declare::actor;
use crate::repo::{self, Here, OnDamage};
use crate::usage;
use code_graph_build::database::open_graph_db;
use code_graph_build::git_source::lazy_commit_reader;
use code_graph_knowledge::transfer::{
    ImportAnswer, Imported, Knowledge, declares_nothing, export_knowledge, import_knowledge,
    parse_knowledge, refusal_in_new_graph,
};
use code_graph_read::{GRAPH_SCHEMA_VERSION, Graph, GraphError, js_json};
use code_graph_tools::ProcessEnv;
use rusqlite::TransactionBehavior;
use serde::Serialize;
use serde_json::json;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// `code-graph knowledge export` and `code-graph knowledge import`.
pub fn knowledge(args: &[String], here: &Here) -> Result<Out, Fail> {
    let values = args::parse(args, &[text("out")]).map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(vec![usage::KNOWLEDGE_USAGE.to_string()]);
    }
    let words: Vec<&str> = values.positionals.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["export"] => export(&values, here),
        ["import", file] if values.text("out").is_none() => import(file, &values, here),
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

fn export(values: &Parsed, here: &Here) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let top = repo::repo_top(here, values.text("repo")).map_err(Fail::Failure)?;
    let file = repo::graph_file(&here.env, &top);
    if !Path::new(&file).exists() {
        return Err(Fail::Failure(format!(
            "no code graph of {top} yet, so nothing is declared in one; {} builds it",
            repo::index_command_text(&top, "HEAD", name_repo)
        )));
    }
    // Standard output under a file's name takes the text alone, as with no `--out`.
    let out = values
        .text("out")
        .map(|out| repo::resolve(&here.cwd, out))
        .filter(|out| descriptor(Path::new(out)).as_deref() != Some("1"));
    if let Some(out) = &out
        && is_graph_file(Path::new(out), Path::new(&file))
    {
        return Err(Fail::Failure(format!(
            "{out} was left as it is: it is the code graph of {top}, or a file SQLite keeps beside it, and an export would replace what it holds; name another file"
        )));
    }
    let (text, is_empty) = exported(&file, &top, name_repo)
        .map_err(|fail| fail.with_damage_advice(OnDamage::Move, &file, &top, name_repo))?;
    let Some(out) = out else {
        // The line end is written by the caller, so the output is the file `--out` writes.
        return Ok(vec![text.trim_end_matches('\n').to_string()]);
    };
    let path = Path::new(&out);
    if is_empty && path.is_file() && descriptor(path).is_none() {
        return Err(Fail::Failure(format!(
            "{out} was left as it is: the graph of {top} declares no area, concept or database, so an export would replace that file with one that holds nothing; name another file, or remove that one first"
        )));
    }
    replace_file(path, &text).map_err(|reason| {
        Fail::Failure(format!(
            "could not write {out}, which is left as it was: {reason}"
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
    let failure =
        |error: rusqlite::Error| Fail::from(GraphError::of(format!("{file}: {error}"), &error));
    let mut graph = Graph::open(file)?;
    // An older graph is exported as it is: `index` could not upgrade a damaged one first.
    if !(1..=GRAPH_SCHEMA_VERSION).contains(&graph.schema_version()) {
        repo::refuse_other_schema(&mut graph, file, top, "HEAD", name_repo)?;
    }
    graph.begin_reading()?;
    let db = graph.connection();
    let text = export_knowledge(db).map_err(failure)?;
    Ok((text, declares_nothing(db).map_err(failure)?))
}

/// As many links as Linux follows; a longer chain is a loop, which the write then fails on.
const LINKS_MAX: usize = 40;

/// `path`, then each path its symlinks lead to in turn.
fn link_chain(path: &Path) -> impl Iterator<Item = PathBuf> {
    std::iter::successors(Some(path.to_path_buf()), |link| {
        let next = fs::read_link(link).ok()?;
        // A relative link is read against the folder it is in.
        Some(link.parent().unwrap_or(Path::new("/")).join(next))
    })
    .take(LINKS_MAX + 1)
}

/// The number of the open file descriptor `path` names, as `/dev/stdout` and `/dev/fd/3` do; `None`
/// for any other path. What it leads to may be a regular file, which a redirect of the shell opened.
fn descriptor(path: &Path) -> Option<String> {
    link_chain(path).find_map(|link| {
        let folder = link.parent()?;
        let holds_descriptors = folder == Path::new("/dev/fd")
            || (folder.starts_with("/proc") && folder.ends_with("fd"));
        holds_descriptors.then(|| link.file_name().map(|name| name.to_string_lossy().into()))?
    })
}

/// The file a write to `path` reaches through its symlinks, there or not yet.
fn link_target(path: &Path) -> PathBuf {
    link_chain(path)
        .last()
        .unwrap_or_else(|| path.to_path_buf())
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
/// file keeps its permissions. A pipe, a device or an open file descriptor is written as it is. The
/// error is why it was not written: a file that could be written in its place, in a folder that takes no
/// new file or mounted by itself, is still refused, as a write cut short would leave neither text.
fn replace_file(path: &Path, text: &str) -> Result<(), String> {
    let plain = |error: io::Error| error.to_string();
    let there = match fs::metadata(path) {
        Ok(there) if !there.is_file() || descriptor(path).is_some() => {
            // Added to the end: a descriptor may lead to a file that holds an earlier command's output,
            // which Linux opens anew, at its start.
            return OpenOptions::new()
                .append(true)
                .open(path)
                .and_then(|mut file| file.write_all(text.as_bytes()))
                .map_err(plain);
        }
        Ok(there) => {
            // A file its owner made read-only is refused, as a write to it would be.
            OpenOptions::new().write(true).open(path).map_err(plain)?;
            Some(there)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(plain(error)),
    };
    let target = link_target(path);
    let folder = target.parent().unwrap_or(Path::new("/")).display();
    let instead =
        "name a file in another folder, or leave out --out and send the output to the file";
    // A process id alone comes back once its process has ended.
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_nanos());
    let run = format!("{}-{started}", std::process::id());
    let (mut new, beside) = new_file_beside(&target, there.is_some(), &run).map_err(|error| {
        format!(
            "an export is first written to a new file beside it, and the folder {folder} takes none ({error}); {instead}"
        )
    })?;
    let written = fill(&mut new, text, there.as_ref());
    // Closed before it is renamed, which Windows needs.
    drop(new);
    written
        .map_err(plain)
        .and_then(|()| {
            fs::rename(&beside, &target).map_err(|error| {
                format!(
                    "a new file could not take its name, as when it is mounted by itself ({error}); {instead}"
                )
            })
        })
        .inspect_err(|_| {
            let _ = fs::remove_file(&beside);
        })
}

/// Makes a file beside `target` under a name nothing has yet, whatever a killed run left there. A
/// `private` one is its owner's alone until it gets the permissions of the file it replaces;
/// any other has those a new file gets, as `target` then does. `run` tells this run's names from
/// those of others.
fn new_file_beside(target: &Path, private: bool, run: &str) -> io::Result<(File, PathBuf)> {
    /// More names than could be taken by chance, so a file system that calls each taken ends the loop.
    const TRIES_MAX: u32 = 1000;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    let mut tried = 0;
    loop {
        let beside = target.with_file_name(format!(".code-graph-export-{run}-{tried}.tmp"));
        match options.open(&beside) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && tried < TRIES_MAX => {
                tried += 1;
            }
            opened => return opened.map(|file| (file, beside)),
        }
    }
}

/// Writes `text` to the new file `file` through to the disk, and gives it the permissions of the file
/// it replaces, `there`.
fn fill(file: &mut File, text: &str, there: Option<&fs::Metadata>) -> io::Result<()> {
    file.write_all(text.as_bytes())?;
    if let Some(there) = there {
        file.set_permissions(permissions_like(there, file)?)?;
    }
    file.sync_all()
}

/// The permissions of `there` for `file`, which is given its group; without those of the group when
/// it cannot be, as they would let another group read it.
#[cfg(unix)]
fn permissions_like(there: &fs::Metadata, file: &File) -> io::Result<fs::Permissions> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt, fchown};
    let has_its_group =
        file.metadata()?.gid() == there.gid() || fchown(file, None, Some(there.gid())).is_ok();
    let mode = there.permissions().mode();
    Ok(fs::Permissions::from_mode(if has_its_group {
        mode
    } else {
        mode & !0o070
    }))
}

#[cfg(not(unix))]
fn permissions_like(there: &fs::Metadata, _file: &File) -> io::Result<fs::Permissions> {
    Ok(there.permissions())
}

fn import(file: &str, values: &Parsed, here: &Here) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let top = repo::repo_top(here, values.text("repo")).map_err(Fail::Failure)?;
    let from = repo::resolve(&here.cwd, file);
    let text = fs::read_to_string(&from)
        .map_err(|error| Fail::Failure(format!("could not read {from}: {error}")))?;
    let refused =
        |reason: String| Fail::Failure(format!("nothing was imported from {from}: {reason}"));
    // Before the graph is opened, which makes one where there is none.
    let knowledge = parse_knowledge(&text).map_err(refused)?;
    let graph = repo::graph_file(&here.env, &top);
    if !Path::new(&graph).exists()
        && let Some(reason) = refusal_in_new_graph(&knowledge)
    {
        return Err(refused(reason));
    }
    let imported = import_into(&here.env, &graph, &top, &knowledge, &from)
        .map_err(|fail| fail.with_damage_advice(OnDamage::Export, &graph, &top, name_repo))?;
    if values.flag("json") {
        return Ok(vec![json_text(&imported)?]);
    }
    let index = repo::index_command_text(&top, "HEAD", name_repo);
    Ok(vec![import_lines(&imported, &from, &index).join("\n")])
}

/// Writes `knowledge` into the graph file `graph` of the repo `top`, made when there is none, in one
/// transaction; a failure, after which nothing was written, names the file `from` they were read from.
fn import_into(
    env: &ProcessEnv,
    graph: &str,
    top: &str,
    knowledge: &Knowledge,
    from: &str,
) -> Result<Imported, Fail> {
    let mut db = open_graph_db(Path::new(graph), repo::PROGRAM)?;
    ignore_graph_folder(graph).map_err(Fail::Failure)?;
    let worded = |reason: &str| format!("nothing was imported from {from}: {reason}");
    let failed = |error: GraphError| {
        let message = worded(&error.message);
        Fail::from(error.worded(message))
    };
    let failure = |error: rusqlite::Error| failed(error.into());
    let writing = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let answer = import_knowledge(&writing, &actor(), knowledge, |commit: &str| {
        lazy_commit_reader(env, top, commit)
    })
    .map_err(|error| failed(error.into()))?;
    let imported = match answer {
        ImportAnswer::Imported(imported) => imported,
        ImportAnswer::Refused { reason } => return Err(Fail::Failure(worded(&reason))),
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

#[cfg(test)]
mod tests {
    use super::{descriptor, new_file_beside};
    use std::fs;
    use std::path::Path;

    #[test]
    fn a_new_file_takes_no_name_that_is_there_and_a_private_one_is_its_owners_alone() {
        let folder =
            std::env::temp_dir().join(format!("code-graph-new-file-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let target = folder.join("kept.json");
        let made: Vec<_> = (0..3)
            .map(|_| new_file_beside(&target, true, "run").unwrap().1)
            .collect();
        assert!(made[0] != made[1] && made[1] != made[2] && made[0] != made[2]);
        #[cfg(unix)]
        for file in &made {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(file).unwrap().permissions().mode();
            assert_eq!(mode & 0o177, 0, "{mode:o}");
        }
        fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn an_open_file_descriptor_is_told_by_its_folder() {
        let number = |path: &str| descriptor(Path::new(path));
        assert_eq!(number("/dev/fd/3").as_deref(), Some("3"));
        assert_eq!(number("/proc/self/fd/1").as_deref(), Some("1"));
        assert_eq!(number("/dev/null"), None);
        assert_eq!(number("/fd/1"), None);
    }
}
