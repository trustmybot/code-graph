//! `code-graph diff`: takes git diff's forms (`diff_form`), builds each side's commit into a layer
//! of the repo's graph and answers what the candidate added, removed and changed against the base
//! (code_graph_read's `graph_diff`). The index and the working folder are each made a commit
//! object first, as `git stash create` makes one, so every later step reads a commit. The checkout's
//! own layer or `base` is reused when it holds the commit asked for, and is otherwise left
//! as it was; a diff layer already holding its commit is reused too. A run drops only the diff layers
//! of earlier runs that are neither among the newest few nor built within the hour, so it never drops
//! a layer another recent run may be reading. The answer is read in one transaction that first checks
//! that both layers still hold their commits; when another program moved or dropped one since, its
//! side is built again (`build_and_read`).
use crate::args::{self, flag, text};
use crate::build_setup::{TYPE_BASED, ignore_graph_folder, strategy_of, typescript_script};
use crate::commands::{Fail, Out};
use crate::repo::{self, Here, OnDamage, PROGRAM};
use crate::usage;
use code_graph_build::database::{
    DIFF_LAYER_PREFIX, diff_layer, drop_diff_layers, layer_row, open_graph_db, refresh_built_at,
};
use code_graph_build::git_source::{
    changed_paths, has_no_commit, index_commit, merge_base, read_blobs, resolve_commit,
    unmerged_paths, working_folder_commit,
};
use code_graph_build::layer::{
    BuildOptions, build_layer, build_two_layers, layer_holds, layer_is_current,
};
use code_graph_read::diff::{
    BlobReader, Caller, Changed, Cut, DiffSymbol, EdgeTarget, MayCaller, Removed, SymbolRef,
};
use code_graph_read::{Graph, GraphDiff, GraphError, graph_diff, js_json};
use code_graph_tools::room::room_for_both;
use code_graph_tools::{CopyPlaces, ProcessEnv, machine_places};
use rusqlite::{Connection, TransactionBehavior};
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::Path;

/// What one side of a diff is, as git diff's arguments name it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Revision {
    /// The commit a ref names.
    Commit(String),
    /// The merge base of two refs, the base of `A...B`.
    MergeBase(String, String),
    /// What the index stages.
    Index,
    /// The working folder's tracked files.
    WorkingFolder,
}

/// The two sides a diff compares and the paths it lists symbols in; no paths lists them all.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffForm {
    pub base: Revision,
    pub candidate: Revision,
    pub paths: Vec<String>,
}

/// The forms `diff` takes, as a refusal names them.
pub const DIFF_FORMS: &str = "<commit> <commit>, <commit>..<commit>, <commit>...<commit>, <commit> (against the working folder), none (the index against the working folder) or --cached [<commit>] (against the index), each then [-- <path>...]";

fn refused(why: String) -> String {
    format!("diff takes git diff's forms: {DIFF_FORMS}; {why}")
}

/// `A..B` or `A...B` split at its `separator`, an empty side read as HEAD, as git reads it; a
/// range of more than two sides is refused. `None` when `revision` holds no `separator`.
fn range(revision: &str, separator: &str) -> Option<Result<(String, String), String>> {
    let (a, b) = revision.split_once(separator)?;
    if a.contains("..") || b.contains("..") {
        return Some(Err(refused(format!("{revision} has more than two sides"))));
    }
    let side = |s: &str| if s.is_empty() { "HEAD" } else { s }.to_string();
    Some(Ok((side(a), side(b))))
}

/// The two sides `git diff` compares given these arguments: `revisions`, the positionals before
/// `--`; `cached`, whether `--cached` or `--staged` was given; and `paths`, those after `--`.
/// - `A B`, `A..B`: commit A against commit B; `A...B`: the merge base of A and B against B.
/// - `A`: commit A against the working folder; none: the index against the working folder.
/// - `--cached [A]`: commit A, default HEAD, against the index.
pub fn diff_form(revisions: &[String], cached: bool, paths: &[String]) -> Result<DiffForm, String> {
    let commit = |revision: &String| -> Result<Revision, String> {
        if revision.is_empty() {
            return Err(refused("an empty commit names none".into()));
        }
        if revision.contains("..") {
            return Err(refused(format!(
                "{revision} is a range, and this form takes a commit"
            )));
        }
        Ok(Revision::Commit(revision.clone()))
    };
    let (base, candidate) = if cached {
        match revisions {
            [] => (Revision::Commit("HEAD".into()), Revision::Index),
            [one] => (commit(one)?, Revision::Index),
            _ => {
                return Err(refused(format!(
                    "--cached takes at most one commit, got {}",
                    revisions.join(" ")
                )));
            }
        }
    } else {
        match revisions {
            [] => (Revision::Index, Revision::WorkingFolder),
            [one] => {
                if let Some(sides) = range(one, "...") {
                    let (a, b) = sides?;
                    (Revision::MergeBase(a, b.clone()), Revision::Commit(b))
                } else if let Some(sides) = range(one, "..") {
                    let (a, b) = sides?;
                    (Revision::Commit(a), Revision::Commit(b))
                } else {
                    (commit(one)?, Revision::WorkingFolder)
                }
            }
            [a, b] => (commit(a)?, commit(b)?),
            _ => {
                return Err(refused(format!(
                    "got {} commits: {}",
                    revisions.len(),
                    revisions.join(" ")
                )));
            }
        }
    };
    Ok(DiffForm {
        base,
        candidate,
        paths: paths.to_vec(),
    })
}

/// One side of the diff: how it was named, what it is, its commit and the layer that holds it.
struct Side {
    reference: String,
    source: &'static str,
    commit: String,
    layer: String,
}

impl Side {
    fn json(&self) -> Value {
        json!({
            "ref": self.reference,
            "source": self.source,
            "commit": self.commit,
            "layer": self.layer,
        })
    }

    fn text(&self) -> String {
        format!(
            "{} ({}, layer {})",
            self.reference,
            &self.commit[..self.commit.len().min(12)],
            self.layer
        )
    }
}

/// How `revision` is named in the answer, what it is, and its commit: a commit object made for it
/// when it is the index or the working folder, as `git_source` makes one.
fn resolve(
    env: &ProcessEnv,
    repo: &str,
    revision: &Revision,
) -> Result<(String, &'static str, String), Fail> {
    let commit_of = |reference: &str| {
        resolve_commit(env, repo, reference)
            .ok_or_else(|| Fail::Failure(format!("{reference} names no commit in {repo}")))
    };
    Ok(match revision {
        Revision::Commit(reference) => (reference.clone(), "commit", commit_of(reference)?),
        Revision::MergeBase(a, b) => {
            let (a_commit, b_commit) = (commit_of(a)?, commit_of(b)?);
            let base = merge_base(env, repo, &a_commit, &b_commit)
                .ok_or_else(|| Fail::Failure(format!("{a} and {b} have no merge base")))?;
            (format!("the merge base of {a} and {b}"), "commit", base)
        }
        Revision::Index => {
            let commit = index_commit(env, repo).map_err(Fail::Failure)?;
            ("index".into(), "index", commit)
        }
        Revision::WorkingFolder => {
            let commit = working_folder_commit(env, repo).map_err(Fail::Failure)?;
            ("working folder".into(), "working-folder", commit)
        }
    })
}

/// The tools of a type-based build of `repo` and where they are found: those of `layer_for`, the
/// reuse check and the build alike.
struct Tools<'a> {
    repo: &'a str,
    places: &'a CopyPlaces,
    /// The TypeScript compiler's process script.
    typescript_script: Option<&'a str>,
    /// Whether the tools of both sides may run at once, given the most bytes of code one tool
    /// reads of each.
    room: fn([u64; 2]) -> bool,
}

fn sql_failure(error: rusqlite::Error) -> Fail {
    GraphError::from(error).into()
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
    Ok(row.is_some_and(|row| {
        layer_is_current(
            &row,
            commit,
            strategy,
            tools.repo,
            tools.places,
            tools.typescript_script,
        )
    }))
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

/// The layer that holds `commit` built by `strategy`: the checkout's own or `base` when one does
/// (`repo::current_layer`), else its diff layer.
fn layer_for(db: &Connection, commit: &str, strategy: &str, tools: &Tools) -> Result<String, Fail> {
    Ok(repo::current_layer(
        db,
        tools.repo,
        commit,
        strategy,
        tools.places,
        tools.typescript_script,
    )
    .map_err(sql_failure)?
    .unwrap_or_else(|| diff_layer(commit)))
}

/// Drops the diff layers no recent run is likely still reading, never `base`'s or `candidate`'s,
/// and builds each side whose layer does not already hold its commit: a diff layer is named by its
/// commit, so runs of the same commits share it. A diff layer reused is refreshed, as `reuse` says.
/// Only diff layers are built: a side whose checkout layer or `base` was built again at another
/// commit since it was chosen moves to its diff layer. When both sides need a type-based build,
/// their language tools run at the same time if the machine has room (`build_two_layers`); by name
/// a build is mostly its write, and writes take turns.
fn build_sides(
    db: &mut Connection,
    tools: &Tools,
    base: &mut Side,
    candidate: &mut Side,
    strategy: &str,
) -> Result<(), Fail> {
    drop_diff_layers(db, &[&base.layer, &candidate.layer]).map_err(sql_failure)?;
    let options = BuildOptions {
        force: false,
        program: Some(PROGRAM.to_string()),
        strategy: Some(strategy.to_string()),
        places: Some(tools.places.clone()),
        typescript_script: tools.typescript_script.map(str::to_string),
    };
    if !make_ready(db, base, strategy, tools)? {
        // Sides of one commit share the layer built here, so the candidate is asked of after it.
        let asked = strategy == TYPE_BASED && base.commit != candidate.commit;
        let candidate_ready = asked && make_ready(db, candidate, strategy, tools)?;
        if asked && !candidate_ready {
            let sides = [&*base, &*candidate].map(|side| (&*side.commit, &*side.layer));
            return Ok(build_two_layers(
                db, tools.repo, sides, &options, tools.room,
            )?);
        }
        build_layer(db, tools.repo, &base.commit, &base.layer, &options)?;
        if candidate_ready {
            return Ok(());
        }
    }
    if !make_ready(db, candidate, strategy, tools)? {
        let side = candidate;
        build_layer(db, tools.repo, &side.commit, &side.layer, &options)?;
    }
    Ok(())
}

/// Whether `side`'s layer can be read as it is; a layer other than a diff layer that no longer can
/// is left to its owner, and the side moves to its diff layer.
fn make_ready(
    db: &mut Connection,
    side: &mut Side,
    strategy: &str,
    tools: &Tools,
) -> Result<bool, Fail> {
    if reuse(db, side, strategy, tools)? {
        return Ok(true);
    }
    if !side.layer.starts_with(DIFF_LAYER_PREFIX) {
        side.layer = diff_layer(&side.commit);
    }
    reuse(db, side, strategy, tools)
}

/// The text of each of `blobs` in `repo`, as `graph_diff` asks for them.
fn blob_texts(
    env: &ProcessEnv,
    repo: &str,
    blobs: &[String],
) -> Result<HashMap<String, String>, String> {
    let blobs: Vec<&str> = blobs.iter().map(String::as_str).collect();
    read_blobs(env, repo, &blobs)
}

/// The answer of the graph in `file` for the sides `base` and `candidate`, listing only the symbols
/// of `paths` when given, `blobs` handing the text of the changed blobs; `None` when a side's layer
/// no longer holds its commit built by `strategy`, as when another program built it again or
/// dropped it. The check and every read run in one read transaction, so they see one state of the
/// graph; it ends with this call, and in WAL mode holds back no writer.
fn read_diff(
    file: &str,
    base: &Side,
    candidate: &Side,
    strategy: &str,
    paths: Option<&BTreeSet<String>>,
    blobs: &mut BlobReader,
) -> Result<Option<GraphDiff>, Fail> {
    let mut graph = Graph::open(file)?;
    graph.begin_reading()?;
    for side in [base, candidate] {
        let row = layer_row(graph.connection(), &side.layer).map_err(sql_failure)?;
        // The language tools are not compared: a layer built with others is still of its commit.
        if !row.is_some_and(|row| layer_holds(&row, &side.commit, strategy, |_| true)) {
            return Ok(None);
        }
    }
    Ok(Some(graph_diff(
        &graph,
        &base.layer,
        &candidate.layer,
        paths,
        blobs,
    )?))
}

/// How often one diff builds its sides and reads them. Each side leaves a layer of another program
/// at most once, for its diff layer, so three reads do unless a diff layer is dropped or built by
/// the other strategy meanwhile.
const READS_MAX: usize = 5;

/// Builds the sides' layers (`build_sides`) and reads the answer with `read`, again while `read`
/// finds a layer that no longer holds its side's commit (`None`), at most `READS_MAX` times.
fn build_and_read<T>(
    db: &mut Connection,
    tools: &Tools,
    base: &mut Side,
    candidate: &mut Side,
    strategy: &str,
    mut read: impl FnMut(&Side, &Side) -> Result<Option<T>, Fail>,
) -> Result<T, Fail> {
    for _ in 0..READS_MAX {
        build_sides(db, tools, base, candidate, strategy)?;
        if let Some(answer) = read(base, candidate)? {
            return Ok(answer);
        }
    }
    Err(Fail::Failure(format!(
        "another program built again or dropped layer {} or {} each of the {READS_MAX} times this diff built and read them; run the diff again once that program is done",
        base.layer, candidate.layer
    )))
}

/// What one diff compared and what it found.
struct Run {
    repo: String,
    strategy: String,
    base: Side,
    candidate: Side,
    answer: GraphDiff,
}

/// Runs the diff `form` names in `repo` by `strategy`: resolves each side to a commit, builds the
/// sides' layers in the graph database `file` and reads the answer. A pathspec is read relative to
/// `pathspec_folder`.
fn run(
    env: &ProcessEnv,
    repo: &str,
    file: &str,
    pathspec_folder: &str,
    form: &DiffForm,
    strategy: &str,
) -> Result<Run, Fail> {
    let reads_index = [&form.base, &form.candidate]
        .iter()
        .any(|side| matches!(side, Revision::Index | Revision::WorkingFolder));
    if reads_index && has_no_commit(env, repo) {
        return Err(Fail::Failure(format!(
            "{repo} has no commit yet; the index and the working folder are compared against HEAD, so commit first"
        )));
    }
    // git cannot write an index with unmerged paths as a tree, so a side that is the index waits
    // for the merge to be resolved; the working folder is written from each file as it is on disk,
    // conflicted ones included, as git diff HEAD reads them.
    let index_side = [&form.base, &form.candidate]
        .iter()
        .any(|side| matches!(side, Revision::Index));
    if index_side {
        let unmerged = unmerged_paths(env, repo).map_err(Fail::Failure)?;
        if !unmerged.is_empty() {
            return Err(Fail::Failure(format!(
                "the index of {repo} has unmerged paths, as in a merge conflict: {}; resolve them before comparing the index, or compare a commit against the working folder or two commits, such as diff HEAD, diff HEAD <commit> or diff <commit>...<commit>",
                unmerged.join(", ")
            )));
        }
    }
    let (base_ref, base_source, base_commit) = resolve(env, repo, &form.base)?;
    let (candidate_ref, candidate_source, candidate_commit) = resolve(env, repo, &form.candidate)?;
    let listed = if form.paths.is_empty() {
        None
    } else {
        Some(
            changed_paths(
                env,
                pathspec_folder,
                &base_commit,
                &candidate_commit,
                &form.paths,
            )
            .map_err(Fail::Failure)?,
        )
    };
    let mut db = open_graph_db(Path::new(file), PROGRAM)?;
    // Only the folder of the repo's own graph file is kept out of git, in a linked worktree its main
    // checkout's; a database named elsewhere is its owner's.
    if file == repo::graph_file(env, repo) {
        ignore_graph_folder(file).map_err(Fail::Failure)?;
    }
    let places = machine_places(env, PROGRAM);
    let script = typescript_script(env);
    let tools = Tools {
        repo,
        places: &places,
        typescript_script: script.as_deref(),
        room: room_for_both,
    };
    let mut base = Side {
        reference: base_ref,
        source: base_source,
        layer: layer_for(&db, &base_commit, strategy, &tools)?,
        commit: base_commit,
    };
    let mut candidate = Side {
        reference: candidate_ref,
        source: candidate_source,
        layer: layer_for(&db, &candidate_commit, strategy, &tools)?,
        commit: candidate_commit,
    };
    let answer = build_and_read(
        &mut db,
        &tools,
        &mut base,
        &mut candidate,
        strategy,
        |base, candidate| {
            read_diff(
                file,
                base,
                candidate,
                strategy,
                listed.as_ref(),
                &mut |blobs| blob_texts(env, repo, blobs),
            )
        },
    )?;
    Ok(Run {
        repo: repo.to_string(),
        strategy: strategy.to_string(),
        base,
        candidate,
        answer,
    })
}

/// The answer of `code-graph diff --json` and of the MCP tool `code_graph_diff`: runs the diff
/// `form` names in `repo` by `strategy`, its layers built in the graph database `file`, a pathspec
/// read relative to `pathspec_folder`, and gives the repo, each side, the strategy and what the
/// candidate added, removed and changed.
pub fn diff_json(
    env: &ProcessEnv,
    repo: &str,
    file: &str,
    pathspec_folder: &str,
    form: &DiffForm,
    strategy: &str,
) -> Result<Value, Fail> {
    let run = run(env, repo, file, pathspec_folder, form, strategy)?;
    let mut object = Map::new();
    object.insert("repo".into(), Value::String(run.repo));
    object.insert("base".into(), run.base.json());
    object.insert("candidate".into(), run.candidate.json());
    object.insert("strategy".into(), Value::String(run.strategy));
    if let Value::Object(fields) = serde_json::to_value(&run.answer)
        .map_err(|e| Fail::Failure(format!("could not write the answer as JSON: {e}")))?
    {
        object.extend(fields);
    }
    Ok(Value::Object(object))
}

/// The options `diff` takes, by the names a command line writes them, and whether each takes a value.
const OPTIONS: [(&str, bool); 7] = [
    ("--strategy", true),
    ("--repo", true),
    ("--json", false),
    ("--help", false),
    ("-h", false),
    ("--cached", false),
    ("--staged", false),
];

/// Refuses an option `diff` does not take, such as git diff's own `--no-index` or `--stat`,
/// naming the forms it takes.
fn refuse_other_options(args: &[String]) -> Result<(), Fail> {
    let mut at = 0;
    while at < args.len() {
        let arg = &args[at];
        at += 1;
        if !arg.starts_with('-') || arg == "-" {
            continue;
        }
        let (name, inline) = match arg.split_once('=') {
            Some((name, _)) => (name, true),
            None => (arg.as_str(), false),
        };
        match OPTIONS.iter().find(|(option, _)| *option == name) {
            Some((_, takes_value)) => {
                if *takes_value && !inline {
                    at += 1;
                }
            }
            None => {
                return Err(Fail::Usage(refused(format!("{name} is not one of them"))));
            }
        }
    }
    Ok(())
}

/// `diffCommand(args)`.
pub fn diff(args: &[String], here: &Here) -> Result<Out, Fail> {
    let (options, paths) = match args.iter().position(|arg| arg == "--") {
        Some(at) => (&args[..at], &args[at + 1..]),
        None => (args, &[][..]),
    };
    refuse_other_options(options)?;
    let values = args::parse(options, &[text("strategy"), flag("cached"), flag("staged")])
        .map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(vec![usage::DIFF_USAGE.to_string()]);
    }
    let form = diff_form(
        &values.positionals,
        values.flag("cached") || values.flag("staged"),
        paths,
    )
    .map_err(Fail::Usage)?;
    let strategy = strategy_of(values.text("strategy"))?;
    let repo = repo::repo_top(here, values.text("repo")).map_err(Fail::Failure)?;
    // git reads a pathspec relative to the folder it runs in: the current one when it is in the repo.
    let in_repo = repo::repo_top(here, None).is_ok_and(|top| top == repo);
    let pathspec_folder = if in_repo {
        here.cwd.to_string_lossy().into_owned()
    } else {
        repo.clone()
    };
    let file = repo::graph_file(&here.env, &repo);
    let name_repo = values.text("repo").is_some();
    let advised = |fail: Fail| fail.with_damage_advice(OnDamage::Export, &file, &repo, name_repo);
    if values.flag("json") {
        let answer = diff_json(&here.env, &repo, &file, &pathspec_folder, &form, &strategy)
            .map_err(advised)?;
        return Ok(vec![js_json::stringify_indented(&answer, "  ")]);
    }
    let Run {
        base,
        candidate,
        answer,
        ..
    } = run(&here.env, &repo, &file, &pathspec_folder, &form, &strategy).map_err(advised)?;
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

fn reference_text(reference: &SymbolRef) -> String {
    let line = reference.line.map(|l| format!(":{l}")).unwrap_or_default();
    format!(
        "{} {}#{}{line}",
        reference.kind, reference.path, reference.qualified_name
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

/// What heads the unresolved references: they are not callers, as each may mean another symbol.
const UNRESOLVED_TITLE: &str = "unresolved references to its name, which may or may not mean it";

fn removed_lines(out: &mut Vec<String>, removed: &Removed) {
    out.push(format!("  {}", symbol_line(&removed.symbol)));
    rows(out, "callers", &removed.callers, caller_text);
    rows(
        out,
        "possible callers",
        &removed.possible_callers,
        may_caller_text,
    );
    rows(out, "test callers", &removed.test_callers, caller_text);
    rows(out, "readers", &removed.readers, caller_text);
    rows(out, "writers", &removed.writers, caller_text);
    rows(out, UNRESOLVED_TITLE, &removed.unresolved, reference_text);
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
    rows(
        out,
        "possible callers",
        &changed.possible_callers,
        may_caller_text,
    );
    rows(out, "test callers", &changed.test_callers, caller_text);
    rows(out, "readers", &changed.readers, caller_text);
    rows(out, "writers", &changed.writers, caller_text);
    rows(out, UNRESOLVED_TITLE, &changed.unresolved, reference_text);
    rows(out, "tests", &changed.tests, String::clone);
    rows(out, "gained", &changed.gained, edge_text);
    rows(out, "lost", &changed.lost, edge_text);
}

#[cfg(all(test, unix))]
mod at_once_tests;

#[cfg(test)]
mod tests {
    use super::{
        DiffForm, READS_MAX, Revision, Side, Tools, blob_texts, build_and_read, build_sides,
        diff_form, layer_for, read_diff,
    };
    use crate::build_setup::NAME_BASED;
    use crate::commands::Fail;
    use crate::repo::{self, PROGRAM};
    use code_graph_build::database::{
        drop_diff_layers, drop_layer, iso_time, layer_row, now_millis, open_graph_db,
    };
    use code_graph_build::git_source::resolve_commit;
    use code_graph_build::layer::{BuildOptions, build_layer};
    use code_graph_read::GraphDiff;
    use code_graph_tools::{CopyPlaces, ProcessEnv, machine_places};
    use rusqlite::Connection;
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
            let file = repo::graph_file(&ProcessEnv::now(), &repo);
            let db = open_graph_db(Path::new(&file), PROGRAM).unwrap();
            let env = ProcessEnv::now();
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
                typescript_script: None,
                room: |_| true,
            }
        }

        fn side(&self, reference: &str) -> Side {
            let commit = resolve_commit(&ProcessEnv::now(), &self.repo, reference).unwrap();
            Side {
                reference: reference.to_string(),
                source: "commit",
                layer: layer_for(&self.db, &commit, NAME_BASED, &self.tools())
                    .ok()
                    .unwrap(),
                commit,
            }
        }

        /// Runs `build_sides` for HEAD~1 against HEAD, as one `code-graph diff` run does.
        fn run(&mut self) -> (Side, Side) {
            let (base, candidate) = (self.side("HEAD~1"), self.side("HEAD"));
            self.build(base, candidate)
        }

        fn build(&mut self, mut base: Side, mut candidate: Side) -> (Side, Side) {
            let tools = Tools {
                repo: &self.repo,
                places: &self.places,
                typescript_script: None,
                room: |_| true,
            };
            assert!(
                build_sides(&mut self.db, &tools, &mut base, &mut candidate, NAME_BASED).is_ok()
            );
            (base, candidate)
        }

        /// Builds `base` against `candidate` and reads the answer as one `code-graph diff` run does,
        /// `between` run on each round's sides after they are built and before they are read.
        fn diff_with(
            &mut self,
            base: &mut Side,
            candidate: &mut Side,
            mut between: impl FnMut(&Side, &Side),
        ) -> Result<GraphDiff, Fail> {
            let tools = Tools {
                repo: &self.repo,
                places: &self.places,
                typescript_script: None,
                room: |_| true,
            };
            build_and_read(
                &mut self.db,
                &tools,
                base,
                candidate,
                NAME_BASED,
                |base, candidate| {
                    between(base, candidate);
                    read_diff(
                        &self.file,
                        base,
                        candidate,
                        NAME_BASED,
                        None,
                        &mut |blobs| blob_texts(&ProcessEnv::now(), &self.repo, blobs),
                    )
                },
            )
        }

        /// Another program that writes the same graph file.
        fn other_program(&self) -> OtherProgram {
            OtherProgram {
                repo: self.repo.clone(),
                db: open_graph_db(Path::new(&self.file), PROGRAM).unwrap(),
            }
        }

        fn set(&self, layer: &str, column: &str, value: &str) {
            self.db
                .execute(
                    &format!("UPDATE layers SET {column} = ?1 WHERE layer = ?2"),
                    [value, layer],
                )
                .unwrap();
        }
    }

    struct OtherProgram {
        repo: String,
        db: Connection,
    }

    impl OtherProgram {
        /// Builds `layer` at the commit `reference` names, replacing what it held.
        fn build(&mut self, layer: &str, reference: &str) {
            let commit = resolve_commit(&ProcessEnv::now(), &self.repo, reference).unwrap();
            build_layer(
                &mut self.db,
                &self.repo,
                &commit,
                layer,
                &BuildOptions::default(),
            )
            .unwrap();
        }
    }

    fn added(answer: &GraphDiff) -> Vec<&str> {
        let items = answer.added.items.iter();
        items.map(|symbol| symbol.qualified_name.as_str()).collect()
    }

    /// The answer, or a panic with the failure's message.
    fn answered(answer: Result<GraphDiff, Fail>) -> GraphDiff {
        match answer {
            Ok(answer) => answer,
            Err(Fail::Failure(message) | Fail::Usage(message)) => panic!("{message}"),
            Err(Fail::Graph(error)) => panic!("{error}"),
        }
    }

    fn form(revisions: &[&str], cached: bool) -> Result<DiffForm, String> {
        let revisions: Vec<String> = revisions.iter().map(|r| r.to_string()).collect();
        diff_form(&revisions, cached, &["src".to_string()])
    }

    fn sides(revisions: &[&str], cached: bool) -> (Revision, Revision) {
        let form = form(revisions, cached).unwrap();
        assert_eq!(form.paths, ["src"]);
        (form.base, form.candidate)
    }

    fn commit(reference: &str) -> Revision {
        Revision::Commit(reference.to_string())
    }

    #[test]
    fn diff_form_reads_each_form_of_git_diff_as_git_does() {
        use Revision::{Index, MergeBase, WorkingFolder};
        assert_eq!(sides(&["A", "B"], false), (commit("A"), commit("B")));
        assert_eq!(sides(&["A..B"], false), (commit("A"), commit("B")));
        assert_eq!(sides(&["A.."], false), (commit("A"), commit("HEAD")));
        assert_eq!(sides(&["..B"], false), (commit("HEAD"), commit("B")));
        assert_eq!(
            sides(&["A...B"], false),
            (MergeBase("A".into(), "B".into()), commit("B"))
        );
        assert_eq!(
            sides(&["A..."], false),
            (MergeBase("A".into(), "HEAD".into()), commit("HEAD"))
        );
        assert_eq!(sides(&["A"], false), (commit("A"), WorkingFolder));
        assert_eq!(sides(&[], false), (Index, WorkingFolder));
        assert_eq!(sides(&[], true), (commit("HEAD"), Index));
        assert_eq!(sides(&["A"], true), (commit("A"), Index));
    }

    #[test]
    fn diff_form_refuses_more_than_two_sides_naming_the_forms() {
        for (revisions, cached, why) in [
            (&["A", "B", "C"][..], false, "got 3 commits: A B C"),
            (&["A..B..C"][..], false, "A..B..C has more than two sides"),
            (&["A...B..C"][..], false, "A...B..C has more than two sides"),
            (
                &["A..B", "C"][..],
                false,
                "A..B is a range, and this form takes a commit",
            ),
            (
                &["A", "B"][..],
                true,
                "--cached takes at most one commit, got A B",
            ),
            (
                &["A..B"][..],
                true,
                "A..B is a range, and this form takes a commit",
            ),
        ] {
            let refusal = form(revisions, cached).unwrap_err();
            assert_eq!(
                refusal,
                format!("diff takes git diff's forms: {}; {why}", super::DIFF_FORMS)
            );
        }
    }

    #[test]
    fn a_reused_layer_built_at_another_commit_before_the_read_does_not_change_the_answer() {
        for layer in ["base", "checkout:main"] {
            let mut fixture = Fixture::new(&format!("raced-{}", layer.replace(':', "-")));
            let mut other = fixture.other_program();
            other.build(layer, "HEAD");
            let (mut base, mut candidate) = (fixture.side("HEAD~1"), fixture.side("HEAD"));
            assert_eq!(candidate.layer, layer);
            let mut reads = 0;
            let answer = answered(fixture.diff_with(&mut base, &mut candidate, |_, _| {
                reads += 1;
                if reads == 1 {
                    other.build(layer, "HEAD~1");
                }
            }));
            assert_eq!(added(&answer), ["fresh"]);
            assert_eq!(reads, 2);
            assert_eq!(candidate.layer, format!("diff:{}", candidate.commit));
            let row = layer_row(&fixture.db, layer).unwrap().unwrap();
            assert_eq!(row.commit_sha, base.commit, "a diff never writes {layer}");
        }
    }

    #[test]
    fn a_layer_no_other_program_moves_is_read_once_where_it_is() {
        let mut fixture = Fixture::new("alone");
        fixture.other_program().build("base", "HEAD");
        let (mut base, mut candidate) = (fixture.side("HEAD~1"), fixture.side("HEAD"));
        let mut reads = 0;
        let answer = answered(fixture.diff_with(&mut base, &mut candidate, |_, _| reads += 1));
        assert_eq!(added(&answer), ["fresh"]);
        assert_eq!((reads, candidate.layer.as_str()), (1, "base"));
    }

    #[test]
    fn a_layer_built_at_another_commit_during_the_read_neither_waits_nor_changes_the_answer() {
        let mut fixture = Fixture::new("snapshot");
        commit_file(
            Path::new(&fixture.repo),
            "def kept():\n    return 2\n\ndef fresh():\n    return kept()\n",
            "third",
        );
        let mut other = fixture.other_program();
        // A build that had to wait for the reader would fail at once instead.
        other.db.pragma_update(None, "busy_timeout", 0).unwrap();
        other.build("base", "HEAD~1");
        let (base, candidate) = fixture.run();
        assert_eq!(base.layer, "base");
        let mut built = false;
        // The blobs are asked for after the symbols are read and before their callers are.
        let answer = read_diff(
            &fixture.file,
            &base,
            &candidate,
            NAME_BASED,
            None,
            &mut |blobs| {
                other.build("base", "HEAD~2");
                built = true;
                blob_texts(&ProcessEnv::now(), &fixture.repo, blobs)
            },
        );
        let answer = answered(answer.map(|answer| answer.expect("both layers held their commits")));
        assert!(built);
        let row = layer_row(&fixture.db, "base").unwrap().unwrap();
        assert_ne!(row.commit_sha, base.commit);
        assert!(added(&answer).is_empty());
        let [changed] = &answer.changed.items[..] else {
            panic!("expected one changed symbol, got {:?}", answer.changed);
        };
        assert_eq!(changed.base.qualified_name, "kept");
        assert_eq!(changed.callers.items[0].qualified_name, "fresh");
    }

    #[test]
    fn a_diff_layer_dropped_or_built_by_the_other_strategy_before_the_read_is_built_again() {
        let mut fixture = Fixture::new("dropped");
        let other = fixture.other_program();
        let (mut base, mut candidate) = (fixture.side("HEAD~1"), fixture.side("HEAD"));
        let mut reads = 0;
        let answer = answered(
            fixture.diff_with(&mut base, &mut candidate, |base, candidate| {
                reads += 1;
                if reads == 1 {
                    drop_layer(&other.db, &base.layer).unwrap();
                    other
                        .db
                        .execute(
                            "UPDATE layers SET strategy = 'type-based' WHERE layer = ?1",
                            [&candidate.layer],
                        )
                        .unwrap();
                }
            }),
        );
        assert_eq!(added(&answer), ["fresh"]);
        assert_eq!(reads, 2);
        assert_eq!(base.layer, format!("diff:{}", base.commit));
    }

    #[test]
    fn a_layer_dropped_before_every_read_fails_after_a_bounded_number_of_reads() {
        let mut fixture = Fixture::new("bound");
        let other = fixture.other_program();
        let (mut base, mut candidate) = (fixture.side("HEAD~1"), fixture.side("HEAD"));
        let mut reads = 0;
        let raced = fixture.diff_with(&mut base, &mut candidate, |base, _| {
            reads += 1;
            drop_layer(&other.db, &base.layer).unwrap();
        });
        let Err(Fail::Failure(message)) = raced else {
            panic!("expected exit status 1's failure");
        };
        assert_eq!(
            message,
            format!(
                "another program built again or dropped layer {} or {} each of the 5 times this diff built and read them; run the diff again once that program is done",
                base.layer, candidate.layer
            )
        );
        assert_eq!(reads, READS_MAX);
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
        // A count the reuse check does not read: a rebuild writes it again, a reuse keeps it.
        fixture.set(&candidate.layer, "files", "999");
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
        let row = layer_row(&fixture.db, &candidate.layer).unwrap().unwrap();
        assert_eq!(row.files, 999, "reused, not rebuilt");
    }

    #[test]
    fn a_side_whose_layer_moved_since_it_was_chosen_is_built_into_its_diff_layer() {
        let mut fixture = Fixture::new("moved");
        fixture.run();
        // The host's base layer holds HEAD when the run chooses it, and another commit when it builds.
        fixture
            .db
            .execute("UPDATE layers SET layer = 'base' WHERE layer LIKE 'diff:%' AND commit_sha = (SELECT commit_sha FROM layers ORDER BY symbols DESC LIMIT 1)", [])
            .unwrap();
        let (base, candidate) = (fixture.side("HEAD~1"), fixture.side("HEAD"));
        assert_eq!(candidate.layer, "base");
        fixture.set("base", "commit_sha", "moved");
        let (_, candidate) = fixture.build(base, candidate);
        assert_eq!(candidate.layer, format!("diff:{}", candidate.commit));
        let base = layer_row(&fixture.db, "base").unwrap().unwrap();
        assert_eq!(base.commit_sha, "moved", "a diff never writes base");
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
