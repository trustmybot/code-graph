//! `code-graph diff <base> <candidate>`: builds each commit into a layer of the repo's graph and
//! answers what the candidate added, removed and changed against the base (code_graph_read's
//! `graph_diff`). The base layer is reused when it holds the commit asked for, and is otherwise
//! left as it was; a diff layer already holding its commit is reused too. A run drops only the
//! diff layers of earlier runs that are neither among the newest few nor built within the hour, so
//! it never drops a layer another recent run may be reading.
use crate::args::{self, text};
use crate::build_setup::{ignore_graph_folder, strategy_of, typescript_script};
use crate::commands::{Fail, Out};
use crate::repo::{self, BASE_LAYER, PROGRAM};
use crate::usage;
use code_graph_build::database::{
    DIFF_LAYER_PREFIX, diff_layer, drop_diff_layers, layer_row, open_graph_db, refresh_built_at,
};
use code_graph_build::git_source::{read_blobs, resolve_commit};
use code_graph_build::layer::{BuildOptions, build_layer, layer_is_current};
use code_graph_read::diff::{Caller, Changed, Cut, DiffSymbol, EdgeTarget, MayCaller, Removed};
use code_graph_read::{Graph, GraphDiff, graph_diff, js_json};
use code_graph_tools::{CopyPlaces, machine_places};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;

/// One side of the diff: the ref asked for, its commit and the layer that holds it.
struct Side {
    reference: String,
    commit: String,
    layer: String,
}

impl Side {
    fn json(&self) -> Value {
        json!({ "ref": self.reference, "commit": self.commit, "layer": self.layer })
    }

    fn text(&self) -> String {
        format!(
            "{} ({})",
            self.reference,
            &self.commit[..self.commit.len().min(12)]
        )
    }
}

/// The tools of a type-based build of `repo` and where they are found: those of `layer_for`, the
/// reuse check and the build alike.
struct Tools<'a> {
    repo: &'a str,
    places: &'a CopyPlaces,
}

fn sql_failure(error: rusqlite::Error) -> Fail {
    Fail::Failure(error.to_string())
}

/// Whether the layer `layer` holds `commit` as `build_layer` would build it now with `strategy`
/// (its commit, extractor, strategy and language tools), so a run can read it as it is.
fn holds(
    db: &Connection,
    layer: &str,
    commit: &str,
    strategy: &str,
    tools: &Tools,
) -> Result<bool, Fail> {
    let row = layer_row(db, layer).map_err(sql_failure)?;
    Ok(row.is_some_and(|row| layer_is_current(&row, commit, strategy, tools.repo, tools.places)))
}

/// Whether this run can read `side`'s layer as it is; when it can and the layer is a diff layer,
/// its `built_at` is set to now in the same IMMEDIATE transaction as the check. `drop_diff_layers`
/// is one IMMEDIATE transaction too, so another run's drop comes either before the check (and this
/// run rebuilds the layer) or after the refresh (and keeps the layer as built in the last hour).
fn reuse(db: &mut Connection, side: &Side, strategy: &str, tools: &Tools) -> Result<bool, Fail> {
    let checking = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql_failure)?;
    let held = holds(&checking, &side.layer, &side.commit, strategy, tools)?;
    if held && side.layer.starts_with(DIFF_LAYER_PREFIX) {
        refresh_built_at(&checking, &side.layer).map_err(sql_failure)?;
    }
    checking.commit().map_err(sql_failure)?;
    Ok(held)
}

/// The layer that holds `commit` built by `strategy`: the base layer when it does, else its diff layer.
fn layer_for(db: &Connection, commit: &str, strategy: &str, tools: &Tools) -> Result<String, Fail> {
    Ok(if holds(db, BASE_LAYER, commit, strategy, tools)? {
        BASE_LAYER.to_string()
    } else {
        diff_layer(commit)
    })
}

/// Drops the diff layers no recent run is likely still reading, never `base`'s or `candidate`'s,
/// and builds each side whose layer does not already hold its commit: a diff layer is named by its
/// commit, so runs of the same commits share it. A diff layer reused is refreshed, as `reuse` says.
fn build_sides(
    db: &mut Connection,
    tools: &Tools,
    base: &Side,
    candidate: &Side,
    strategy: &str,
) -> Result<(), Fail> {
    drop_diff_layers(db, &[&base.layer, &candidate.layer]).map_err(sql_failure)?;
    let env: HashMap<String, String> = std::env::vars().collect();
    let options = BuildOptions {
        force: false,
        program: Some(PROGRAM.to_string()),
        strategy: Some(strategy.to_string()),
        places: Some(tools.places.clone()),
        typescript_script: typescript_script(&env),
    };
    for side in [base, candidate] {
        if !reuse(db, side, strategy, tools)? {
            build_layer(db, tools.repo, &side.commit, &side.layer, &options)
                .map_err(Fail::Failure)?;
        }
    }
    Ok(())
}

/// The answer of the graph in `file` for the layers `base` and `candidate`, reading changed blobs
/// from `repo`; a layer another run dropped since the build fails, naming it.
fn read_diff(file: &str, repo: &str, base: &str, candidate: &str) -> Result<GraphDiff, Fail> {
    let graph = Graph::open(file).map_err(Fail::from)?;
    Ok(graph_diff(&graph, base, candidate, &mut |blobs| {
        let blobs: Vec<&str> = blobs.iter().map(String::as_str).collect();
        read_blobs(repo, &blobs)
    })?)
}

/// `diffCommand(args)`.
pub fn diff(args: &[String], cwd: &Path) -> Result<Out, Fail> {
    let values = args::parse(args, &[text("strategy")]).map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(vec![usage::DIFF_USAGE.to_string()]);
    }
    let [base_ref, candidate_ref] = values.positionals.as_slice() else {
        return Err(Fail::Usage(format!(
            "diff takes a base and a candidate commit, got {}",
            if values.positionals.is_empty() {
                "none".to_string()
            } else {
                values.positionals.join(" ")
            }
        )));
    };
    let strategy = strategy_of(values.text("strategy"))?;
    let repo = repo::repo_top(cwd, values.text("repo")).map_err(Fail::Failure)?;
    let commit_of = |reference: &str| {
        resolve_commit(&repo, reference)
            .ok_or_else(|| Fail::Failure(format!("{reference} names no commit in {repo}")))
    };
    let base_commit = commit_of(base_ref)?;
    let candidate_commit = commit_of(candidate_ref)?;
    let file = repo::graph_file(&repo);
    let mut db = open_graph_db(Path::new(&file), PROGRAM).map_err(Fail::Failure)?;
    ignore_graph_folder(&file).map_err(Fail::Failure)?;
    let env: HashMap<String, String> = std::env::vars().collect();
    let places = machine_places(&env, PROGRAM);
    let tools = Tools {
        repo: &repo,
        places: &places,
    };
    let base = Side {
        reference: base_ref.clone(),
        layer: layer_for(&db, &base_commit, &strategy, &tools)?,
        commit: base_commit,
    };
    let candidate = Side {
        reference: candidate_ref.clone(),
        layer: layer_for(&db, &candidate_commit, &strategy, &tools)?,
        commit: candidate_commit,
    };
    build_sides(&mut db, &tools, &base, &candidate, &strategy)?;
    drop(db);
    let answer = read_diff(&file, &repo, &base.layer, &candidate.layer)?;
    if values.flag("json") {
        let mut object = Map::new();
        object.insert("repo".into(), Value::String(repo.clone()));
        object.insert("base".into(), base.json());
        object.insert("candidate".into(), candidate.json());
        object.insert("strategy".into(), Value::String(strategy));
        if let Value::Object(fields) = serde_json::to_value(&answer)
            .map_err(|e| Fail::Failure(format!("could not write the answer as JSON: {e}")))?
        {
            object.extend(fields);
        }
        return Ok(vec![js_json::stringify_indented(
            &Value::Object(object),
            "  ",
        )]);
    }
    let mut out = vec![format!(
        "{} -> {}: {} added, {} removed, {} changed",
        base.text(),
        candidate.text(),
        answer.added.total,
        answer.removed.total,
        answer.changed.total
    )];
    if answer.added.total > 0 {
        out.push("Added:".into());
        for symbol in &answer.added.items {
            out.push(format!("  {}", symbol_line(symbol)));
        }
        more(&mut out, "  ", &answer.added);
    }
    if answer.removed.total > 0 {
        out.push("Removed:".into());
        for removed in &answer.removed.items {
            removed_lines(&mut out, removed);
        }
        more(&mut out, "  ", &answer.removed);
    }
    if answer.changed.total > 0 {
        out.push("Changed:".into());
        for changed in &answer.changed.items {
            changed_lines(&mut out, changed);
        }
        more(&mut out, "  ", &answer.changed);
    }
    Ok(vec![out.join("\n")])
}

fn lines_text(start: Option<i64>, end: Option<i64>) -> String {
    match (start, end) {
        (Some(start), Some(end)) if start == end => format!("line {start}"),
        (Some(start), Some(end)) => format!("lines {start}-{end}"),
        (Some(start), None) => format!("line {start}"),
        _ => "no line".into(),
    }
}

fn symbol_line(symbol: &DiffSymbol) -> String {
    format!(
        "{} {}#{} ({})",
        symbol.kind,
        symbol.path,
        symbol.qualified_name,
        lines_text(symbol.start_line, symbol.end_line)
    )
}

/// "… and N more" under a list that was cut.
fn more<T>(out: &mut Vec<String>, indent: &str, list: &Cut<T>) {
    if list.total > list.items.len() {
        out.push(format!(
            "{indent}... and {} more",
            list.total - list.items.len()
        ));
    }
}

fn caller_text(caller: &Caller) -> String {
    let line = caller.line.map(|l| format!(":{l}")).unwrap_or_default();
    format!(
        "{} {}#{}{line} ({})",
        caller.kind, caller.path, caller.qualified_name, caller.edge
    )
}

fn may_caller_text(caller: &MayCaller) -> String {
    let line = caller.line.map(|l| format!(":{l}")).unwrap_or_default();
    format!(
        "{} {}#{}{line} ({}, {}; {})",
        caller.kind, caller.path, caller.qualified_name, caller.edge, caller.label, caller.rule
    )
}

fn edge_text(edge: &EdgeTarget) -> String {
    format!(
        "{} {} {}#{}",
        edge.edge, edge.kind, edge.path, edge.qualified_name
    )
}

/// A titled list of one symbol, each row on its own line, with the count past the cut.
fn rows<T>(out: &mut Vec<String>, title: &str, list: &Cut<T>, row: impl Fn(&T) -> String) {
    if list.total == 0 {
        return;
    }
    out.push(format!("    {title} ({}):", list.total));
    for item in &list.items {
        out.push(format!("      {}", row(item)));
    }
    more(out, "      ", list);
}

fn removed_lines(out: &mut Vec<String>, removed: &Removed) {
    out.push(format!("  {}", symbol_line(&removed.symbol)));
    rows(out, "callers", &removed.callers, caller_text);
    rows(out, "may callers", &removed.may_callers, may_caller_text);
    rows(out, "tests", &removed.tests, String::clone);
}

fn changed_lines(out: &mut Vec<String>, changed: &Changed) {
    out.push(format!(
        "  {} -> {} ({} changed)",
        symbol_line(&changed.base),
        lines_text(changed.candidate.start_line, changed.candidate.end_line),
        changed.why.join(" and ")
    ));
    rows(out, "callers", &changed.callers, caller_text);
    rows(out, "may callers", &changed.may_callers, may_caller_text);
    rows(out, "tests", &changed.tests, String::clone);
    rows(out, "gained", &changed.gained, edge_text);
    rows(out, "lost", &changed.lost, edge_text);
}

#[cfg(test)]
mod tests {
    use super::{Side, Tools, build_sides, layer_for, read_diff};
    use crate::build_setup::NAME_BASED;
    use crate::commands::Fail;
    use crate::repo::{self, PROGRAM};
    use code_graph_build::database::{
        drop_diff_layers, drop_layer, iso_time, layer_row, now_millis, open_graph_db,
    };
    use code_graph_build::git_source::resolve_commit;
    use code_graph_tools::{CopyPlaces, machine_places};
    use rusqlite::Connection;
    use std::collections::HashMap;
    use std::path::Path;
    use std::process::Command;

    fn git(repo: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args(["-c", "user.name=test", "-c", "user.email=test@example.com"])
            .args(args)
            .current_dir(repo)
            .status()
            .expect("git runs");
        assert!(status.success(), "git {args:?} failed");
    }

    fn commit_file(repo: &Path, text: &str, message: &str) {
        std::fs::write(repo.join("shop.py"), text).unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-q", "-m", message]);
    }

    /// A temp folder removed when it goes out of scope, so a failed assertion does not leave it.
    struct TempFolder(std::path::PathBuf);

    impl Drop for TempFolder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A repo of two commits, its graph opened for write, and this machine's tool places.
    struct Fixture {
        _folder: TempFolder,
        repo: String,
        file: String,
        db: Connection,
        places: CopyPlaces,
    }

    impl Fixture {
        fn new(name: &str) -> Fixture {
            let folder = TempFolder(
                std::env::temp_dir().join(format!("cg-diff-{name}-{}", std::process::id())),
            );
            let dir = &folder.0;
            let _ = std::fs::remove_dir_all(dir);
            std::fs::create_dir_all(dir).unwrap();
            git(dir, &["init", "-q"]);
            commit_file(dir, "def kept():\n    return 1\n", "first");
            commit_file(
                dir,
                "def kept():\n    return 1\n\ndef fresh():\n    return kept()\n",
                "second",
            );
            let repo = std::fs::canonicalize(dir)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let file = repo::graph_file(&repo);
            let db = open_graph_db(Path::new(&file), PROGRAM).unwrap();
            let env: HashMap<String, String> = std::env::vars().collect();
            Fixture {
                _folder: folder,
                repo,
                file,
                db,
                places: machine_places(&env, PROGRAM),
            }
        }

        fn tools(&self) -> Tools<'_> {
            Tools {
                repo: &self.repo,
                places: &self.places,
            }
        }

        fn side(&self, reference: &str) -> Side {
            let commit = resolve_commit(&self.repo, reference).unwrap();
            Side {
                reference: reference.to_string(),
                layer: layer_for(&self.db, &commit, NAME_BASED, &self.tools())
                    .ok()
                    .unwrap(),
                commit,
            }
        }

        /// Runs `build_sides` for HEAD~1 against HEAD, as one `code-graph diff` run does.
        fn run(&mut self) -> (Side, Side) {
            let base = self.side("HEAD~1");
            let candidate = self.side("HEAD");
            let tools = Tools {
                repo: &self.repo,
                places: &self.places,
            };
            assert!(build_sides(&mut self.db, &tools, &base, &candidate, NAME_BASED).is_ok());
            (base, candidate)
        }

        fn set(&self, layer: &str, column: &str, value: &str) {
            self.db
                .execute(
                    &format!("UPDATE layers SET {column} = ?1 WHERE layer = ?2"),
                    [value, layer],
                )
                .unwrap();
        }

        fn layer_symbols(&self, layer: &str) -> i64 {
            self.db
                .query_row(
                    "SELECT COUNT(*) FROM symbols WHERE layer = ?1",
                    [layer],
                    |row| row.get(0),
                )
                .unwrap()
        }
    }

    #[test]
    fn a_layer_another_run_dropped_before_the_read_fails_naming_it() {
        let mut fixture = Fixture::new("race");
        let (base, candidate) = fixture.run();
        // Another run drops this run's layers between its build and its read, as it may once five
        // other diffs have been built since and an hour has passed.
        drop_layer(&fixture.db, &base.layer).unwrap();
        drop_layer(&fixture.db, &candidate.layer).unwrap();
        let raced = read_diff(&fixture.file, &fixture.repo, &base.layer, &candidate.layer);
        let Err(Fail::Failure(message)) = raced else {
            panic!("expected the read to fail with exit status 1's failure");
        };
        assert_eq!(
            message,
            format!(
                "the graph has no layer {}: another code-graph diff run may have replaced it; run the diff again",
                base.layer
            )
        );
        assert_eq!(base.layer, format!("diff:{}", base.commit));
    }

    #[test]
    fn a_run_reusing_an_old_diff_layer_refreshes_it_so_a_later_drop_keeps_it() {
        let mut fixture = Fixture::new("refresh");
        let (base, candidate) = fixture.run();
        let now = now_millis();
        // Both layers were built two hours ago, and four diffs have been built since.
        for layer in [&base.layer, &candidate.layer] {
            fixture.set(layer, "built_at", &iso_time(now - 120 * 60_000));
        }
        for (index, layer) in ["diff:n1", "diff:n2", "diff:n3", "diff:n4"]
            .iter()
            .enumerate()
        {
            fixture
                .db
                .execute(
                    "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved) VALUES (?1, 'c', 1, ?2, 0, 0, 0, 0)",
                    rusqlite::params![layer, iso_time(now - (90 - index as i64) * 60_000)],
                )
                .unwrap();
        }
        let symbols = fixture.layer_symbols(&candidate.layer);
        let started = iso_time(now_millis());
        fixture.run();
        // Another run's cleanup, not keeping this run's layers, keeps them as recently built.
        drop_diff_layers(&mut fixture.db, &[]).unwrap();
        for layer in [&base.layer, &candidate.layer] {
            let row = layer_row(&fixture.db, layer)
                .unwrap()
                .unwrap_or_else(|| panic!("{layer} was dropped"));
            assert!(row.built_at >= started, "{layer} built at {}", row.built_at);
        }
        // Reused, not rebuilt.
        assert_eq!(fixture.layer_symbols(&candidate.layer), symbols);
    }

    #[test]
    fn a_diff_layer_built_with_other_language_tools_is_rebuilt() {
        let mut fixture = Fixture::new("tools");
        let (_, candidate) = fixture.run();
        // As if built by language tools this run would not build with.
        fixture.set(&candidate.layer, "built_with", "{}");
        fixture.run();
        let row = layer_row(&fixture.db, &candidate.layer)
            .unwrap()
            .expect("rebuilt");
        assert_eq!(row.built_with, None);
    }
}
