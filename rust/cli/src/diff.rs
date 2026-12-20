//! `code-graph diff <base> <candidate>`: builds each commit into a layer of the repo's graph and
//! answers what the candidate added, removed and changed against the base (code_graph_read's
//! `graph_diff`). The base layer is reused when it holds the commit asked for, and is otherwise
//! left as it was; the diff layers of earlier runs are dropped, so only the latest run's are kept.
use crate::args::{self, text};
use crate::build_setup::{ignore_graph_folder, strategy_of, typescript_script};
use crate::commands::{Fail, Out};
use crate::repo::{self, BASE_LAYER, PROGRAM};
use crate::usage;
use code_graph_build::database::{diff_layer, drop_diff_layers, layer_row, open_graph_db};
use code_graph_build::git_source::{read_blobs, resolve_commit};
use code_graph_build::layer::{BuildOptions, build_layer};
use code_graph_read::diff::{Caller, Changed, Cut, DiffSymbol, EdgeTarget, MayCaller, Removed};
use code_graph_read::{EXTRACTOR_VERSION, Graph, graph_diff, js_json};
use code_graph_tools::machine_places;
use rusqlite::Connection;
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

/// The layer that holds `commit` built by `strategy`: the base layer when it does, else its diff layer.
fn layer_for(db: &Connection, commit: &str, strategy: &str) -> Result<String, Fail> {
    let base = layer_row(db, BASE_LAYER).map_err(|e| Fail::Failure(e.to_string()))?;
    let held = base.is_some_and(|row| {
        row.commit_sha == commit && row.extractor == EXTRACTOR_VERSION && row.strategy == strategy
    });
    Ok(if held {
        BASE_LAYER.to_string()
    } else {
        diff_layer(commit)
    })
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
    let base = Side {
        reference: base_ref.clone(),
        layer: layer_for(&db, &base_commit, &strategy)?,
        commit: base_commit,
    };
    let candidate = Side {
        reference: candidate_ref.clone(),
        layer: layer_for(&db, &candidate_commit, &strategy)?,
        commit: candidate_commit,
    };
    drop_diff_layers(&db, &[&base.layer, &candidate.layer])
        .map_err(|e| Fail::Failure(e.to_string()))?;
    let env: HashMap<String, String> = std::env::vars().collect();
    let options = BuildOptions {
        force: false,
        program: Some(PROGRAM.to_string()),
        strategy: Some(strategy.clone()),
        places: Some(machine_places(&env, PROGRAM)),
        typescript_script: typescript_script(&env),
    };
    for side in [&base, &candidate] {
        if side.layer != BASE_LAYER {
            build_layer(&mut db, &repo, &side.commit, &side.layer, &options)
                .map_err(Fail::Failure)?;
        }
    }
    // A test hook: drops the diff layers between the build and the read, as another run's start does.
    if std::env::var_os("CODE_GRAPH_TEST_DROP_DIFF_LAYERS_BEFORE_READ").is_some() {
        drop_diff_layers(&db, &[]).map_err(|e| Fail::Failure(e.to_string()))?;
    }
    drop(db);
    let graph = Graph::open(&file).map_err(Fail::from)?;
    let answer = graph_diff(&graph, &base.layer, &candidate.layer, &mut |blobs| {
        let blobs: Vec<&str> = blobs.iter().map(String::as_str).collect();
        read_blobs(&repo, &blobs)
    })?;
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
