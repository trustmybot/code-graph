//! The commands on what a repo's readers declare: `area`, `concept` and `database`, each with `set`
//! and `remove`, and the `list` of areas and of databases (concept_list.rs has the concepts'), which
//! opens the graph as the other reads do. The writes go through code-graph-knowledge, as the
//! package's functions do, so both refuse the same things; a refused write leaves graph.db as it was.
use crate::args::{self, Opt, Parsed, text, texts};
use crate::commands::{Fail, Out, REF, answer_read};
use crate::mcp::{area_answer, area_list_answer};
use crate::repo::{self, GraphRead, Here, OnDamage, PROGRAM, js_trim};
use crate::usage;
use code_graph_build::database::{BASE_LAYER, layer_row, open_graph_db};
use code_graph_build::git_source::lazy_commit_reader;
use code_graph_knowledge::concepts::{AnchorInput, ConceptInput, remove_concept, upsert_concept};
use code_graph_knowledge::databases::{
    DatabaseInput, list_databases, remove_database, upsert_database,
};
use code_graph_knowledge::writes::{AreaInput, Placement, Written, remove_area, upsert_area};
use code_graph_knowledge::{checked_layer, parse_anchor};
use code_graph_read::{GraphError, LookupError, area_list, js_json, text as lines};
use rusqlite::{Connection, TransactionBehavior};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;

/// The kinds of a concept, as the table `concepts` allows them.
const CONCEPT_KINDS: [&str; 2] = ["flow", "rule"];

/// What an entry is, as the messages name it, and the table that holds it by name.
struct Entry {
    word: &'static str,
    plural: &'static str,
    table: &'static str,
    usage: &'static str,
}

const AREA: Entry = Entry {
    word: "area",
    plural: "areas",
    table: "areas",
    usage: usage::AREA_USAGE,
};
const CONCEPT: Entry = Entry {
    word: "concept",
    plural: "concepts",
    table: "concepts",
    usage: usage::CONCEPT_USAGE,
};
const DATABASE: Entry = Entry {
    word: "database",
    plural: "named databases",
    table: "databases",
    usage: usage::DATABASE_USAGE,
};

/// `area list`, `area set` and `area remove`.
pub fn area(args: &[String], here: &Here) -> Result<Out, Fail> {
    let (action, rest) = subcommand(args);
    match action {
        "list" => list_entries(
            &AREA,
            rest,
            here,
            |read| Ok(area_list_answer(read, None)?),
            lines::area_list_lines,
        ),
        "set" => area_set(rest, here),
        "remove" => remove(&AREA, rest, here, remove_area),
        "--help" | "-h" => Ok(vec![AREA.usage.to_string()]),
        other => Err(no_subcommand(&AREA, other)),
    }
}

/// `concept remove`.
pub fn concept_remove(args: &[String], here: &Here) -> Result<Out, Fail> {
    remove(&CONCEPT, args, here, remove_concept)
}

/// `database list`, `database set` and `database remove`.
pub fn database(args: &[String], here: &Here) -> Result<Out, Fail> {
    let (action, rest) = subcommand(args);
    match action {
        "list" => list_entries(
            &DATABASE,
            rest,
            here,
            databases_answer,
            lines::database_list_lines,
        ),
        "set" => database_set(rest, here),
        "remove" => remove(&DATABASE, rest, here, remove_database),
        "--help" | "-h" => Ok(vec![DATABASE.usage.to_string()]),
        other => Err(no_subcommand(&DATABASE, other)),
    }
}

/// The subcommand named first, empty when there is none, and the arguments after it.
fn subcommand(args: &[String]) -> (&str, &[String]) {
    args.split_first()
        .map_or(("", args), |(action, rest)| (action.as_str(), rest))
}

fn no_subcommand(entry: &Entry, given: &str) -> Fail {
    Fail::Usage(if given.is_empty() {
        format!("{} needs a subcommand: list, set or remove", entry.word)
    } else {
        format!("{} has no subcommand {given}", entry.word)
    })
}

fn failure(error: impl std::fmt::Display) -> Fail {
    Fail::Failure(error.to_string())
}

/// A failure of SQLite on the graph, with its result code.
fn graph_failure(error: rusqlite::Error) -> Fail {
    GraphError::from(error).into()
}

/// The options of a subcommand and the one name it takes, as given; `None` when its help is asked.
fn parse(
    entry: &Entry,
    action: &str,
    args: &[String],
    options: &[Opt],
) -> Result<Option<(Parsed, String)>, Fail> {
    let values = args::parse(args, options).map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(None);
    }
    let name = match values.positionals.as_slice() {
        [name] if !js_trim(name).is_empty() => name.clone(),
        given => {
            return Err(Fail::Usage(format!(
                "{} {action} takes one name, quoted when it holds a space, got {}",
                entry.word,
                given.len()
            )));
        }
    };
    Ok(Some((values, name)))
}

/// The value of an option a write needs; one left out or blank is a usage error.
fn required(values: &Parsed, entry: &Entry, option: &str) -> Result<String, Fail> {
    values
        .text(option)
        .map(js_trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| Fail::Usage(format!("{} set needs --{option} <text>", entry.word)))
}

fn list(values: &Parsed, option: &str) -> Vec<String> {
    values
        .texts(option)
        .map(<[String]>::to_vec)
        .unwrap_or_default()
}

/// `<entry> list`: every entry, as `answer` reads them and `to_lines` prints them.
fn list_entries(
    entry: &Entry,
    args: &[String],
    here: &Here,
    answer: fn(&GraphRead) -> Result<Value, Fail>,
    to_lines: fn(&Value) -> Vec<String>,
) -> Result<Out, Fail> {
    let values = args::parse(args, &[REF]).map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(vec![entry.usage.to_string()]);
    }
    if !values.positionals.is_empty() {
        return Err(Fail::Usage(format!(
            "{} list takes no arguments, got {}",
            entry.word,
            values.positionals.join(" ")
        )));
    }
    answer_read(&values, here, answer, to_lines)
}

/// The named databases, by name, as the package's `listDatabases` gives them.
fn databases_answer(read: &GraphRead) -> Result<Value, Fail> {
    let graph = &read.graph;
    let databases = graph
        .read(|db| list_databases(db).map_err(|error| LookupError::read(graph.file(), error)))?;
    Ok(json!({ "databases": to_value(databases)? }))
}

/// The layer a write is checked against and the commit it holds.
struct Checked {
    repo: String,
    layer: String,
    commit: String,
}

impl Checked {
    /// How a message names the layer, as code-graph-knowledge's refusals do.
    fn words(&self) -> String {
        if self.layer == BASE_LAYER {
            "the base branch".to_string()
        } else {
            format!("the layer {}", self.layer)
        }
    }

    fn commit_start(&self) -> &str {
        &self.commit[..self.commit.len().min(12)]
    }
}

/// The name the graph holds the entry `given` names under: with the spaces around it when it has an
/// entry of that very name, as an older program could write one, else without them.
fn held_name(db: &Connection, entry: &Entry, given: &str) -> Result<String, Fail> {
    let bare = js_trim(given);
    Ok(if bare != given && holds(db, entry, given)? {
        given.to_string()
    } else {
        bare.to_string()
    })
}

/// Runs `work` on the repo's graph in one write transaction, committed only when it succeeds, and
/// answers the row it gives as JSON with --json, else as its line. The graph is opened as `index`
/// opens it, with the same refusals, but never made here.
fn write(
    values: &Parsed,
    here: &Here,
    work: impl FnOnce(&Connection, &Checked) -> Result<(Value, String), Fail>,
) -> Result<Out, Fail> {
    let name_repo = values.text("repo").is_some();
    let repo = repo::repo_top(here, values.text("repo")).map_err(Fail::Failure)?;
    let no_graph = || {
        Fail::Failure(format!(
            "no code graph of {repo} yet; run {} to build it first",
            repo::index_command_text(&repo, "HEAD", name_repo)
        ))
    };
    let file = repo::graph_file(&here.env, &repo);
    if !Path::new(&file).exists() {
        return Err(no_graph());
    }
    let written = || -> Result<(Value, String), Fail> {
        let mut db = open_graph_db(Path::new(&file), PROGRAM)?;
        let writing = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(graph_failure)?;
        let layer = checked_layer(&writing).map_err(graph_failure)?;
        let commit = layer_row(&writing, &layer)
            .map_err(graph_failure)?
            .ok_or_else(no_graph)?
            .commit_sha;
        let checked = Checked {
            repo: repo.clone(),
            layer,
            commit,
        };
        let written = work(&writing, &checked)?;
        writing.commit().map_err(graph_failure)?;
        Ok(written)
    };
    let (row, line) = written()
        .map_err(|fail| fail.with_damage_advice(OnDamage::Export, &file, &repo, name_repo))?;
    Ok(vec![if values.flag("json") {
        js_json::stringify_indented(&row, "  ")
    } else {
        line
    }])
}

/// Who wrote a row, as JSON text: this program, as it is not told who runs it.
pub(crate) fn actor() -> String {
    json!({ "kind": "program", "source": PROGRAM }).to_string()
}

fn holds(db: &Connection, entry: &Entry, name: &str) -> Result<bool, Fail> {
    db.query_row(
        &format!(
            "SELECT EXISTS (SELECT 1 FROM {} WHERE name = ?1 OR id = ?1)",
            entry.table
        ),
        [name],
        |row| row.get(0),
    )
    .map_err(graph_failure)
}

fn names(db: &Connection, entry: &Entry) -> Result<Vec<String>, Fail> {
    db.prepare(&format!("SELECT name FROM {} ORDER BY name", entry.table))
        .and_then(|mut all| all.query_map([], |row| row.get(0))?.collect())
        .map_err(graph_failure)
}

fn to_value(row: impl Serialize) -> Result<Value, Fail> {
    serde_json::to_value(row).map_err(failure)
}

/// "Added area billing" or "Replaced area billing", then what it holds and what it was checked against.
fn set_line(entry: &Entry, name: &str, existed: bool, what: &str, checked: &Checked) -> String {
    format!(
        "{} {} {name}: {what}; checked against {} at {}.",
        if existed { "Replaced" } else { "Added" },
        entry.word,
        checked.words(),
        checked.commit_start()
    )
}

fn counted(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// `<entry> remove <name>`: a name the graph does not hold is refused with those it does.
fn remove<T>(
    entry: &Entry,
    args: &[String],
    here: &Here,
    run: fn(&Connection, &str) -> rusqlite::Result<Written<T>>,
) -> Result<Out, Fail> {
    let Some((values, name)) = parse(entry, "remove", args, &[])? else {
        return Ok(vec![entry.usage.to_string()]);
    };
    write(&values, here, |db, _| {
        let name = held_name(db, entry, &name)?;
        if !holds(db, entry, &name)? {
            let held = names(db, entry)?;
            let held = if held.is_empty() {
                format!("it has no {}", entry.plural)
            } else {
                format!("the {} it has: {}", entry.plural, held.join(", "))
            };
            return Err(Fail::Failure(format!(
                "no {} {name} in the code graph; {held}",
                entry.word
            )));
        }
        match run(db, &name).map_err(graph_failure)? {
            Written::Removed { removed } => {
                let line = format!("Removed {} {removed}.", entry.word);
                Ok((json!({ "removed": removed }), line))
            }
            Written::Refused { reason } => Err(Fail::Failure(reason)),
            Written::Area { .. } | Written::Database { .. } => {
                Err(failure("the removal answered a written row"))
            }
        }
    })
}

/// Each `--place <path#Qualified.name>`; `None` when none is given.
fn symbols(values: &Parsed) -> Result<Option<Vec<Placement>>, Fail> {
    let Some(given) = values.texts("place") else {
        return Ok(None);
    };
    given
        .iter()
        .map(|text| match parse_anchor(text) {
            (path, qualified_name) if !path.is_empty() && !qualified_name.is_empty() => {
                Ok(Placement {
                    path,
                    qualified_name,
                })
            }
            _ => Err(Fail::Usage(format!(
                "--place takes <path#Qualified.name>, got {text}"
            ))),
        })
        .collect::<Result<_, _>>()
        .map(Some)
}

fn area_set(args: &[String], here: &Here) -> Result<Out, Fail> {
    let options = [
        text("purpose"),
        texts("include"),
        texts("exclude"),
        text("parent"),
        texts("place"),
    ];
    let Some((values, name)) = parse(&AREA, "set", args, &options)? else {
        return Ok(vec![AREA.usage.to_string()]);
    };
    let mut input = AreaInput {
        purpose: required(&values, &AREA, "purpose")?,
        include: list(&values, "include"),
        exclude: list(&values, "exclude"),
        parent: values.text("parent").map(str::to_string),
        symbols: symbols(&values)?,
        name,
    };
    write(&values, here, |db, checked| {
        input.name = held_name(db, &AREA, &input.name)?;
        let existing = area_list::area_answer(db, &input.name).map_err(graph_failure)?;
        let existed = existing.is_some();
        // `upsert_area` replaces the symbols placed by name with those given, so the ones to keep are given again.
        if input.symbols.is_none() {
            input.symbols = existing.map(|area| {
                area.symbols
                    .into_iter()
                    .map(|symbol| Placement {
                        path: symbol.path,
                        qualified_name: symbol.qualified_name,
                    })
                    .collect()
            });
        }
        match upsert_area(db, &actor(), &input, &checked.commit).map_err(graph_failure)? {
            Written::Area { area } => {
                let files = counted(usize::try_from(area.files).unwrap_or(0), "file", "files");
                let what = match area.symbols.len() {
                    0 => files,
                    n => format!("{files} and {} by name", counted(n, "symbol", "symbols")),
                };
                let line = set_line(&AREA, &area.name, existed, &what, checked);
                Ok((area_answer(to_value(area)?), line))
            }
            Written::Refused { reason } => Err(Fail::Failure(reason)),
            Written::Database { .. } | Written::Removed { .. } => {
                Err(failure("the write answered no area"))
            }
        }
    })
}

/// `concept set`.
pub fn concept_set(args: &[String], here: &Here) -> Result<Out, Fail> {
    let options = [
        text("kind"),
        text("body"),
        texts("anchor"),
        text("design-page"),
    ];
    let Some((values, name)) = parse(&CONCEPT, "set", args, &options)? else {
        return Ok(vec![CONCEPT.usage.to_string()]);
    };
    let kind = values.text("kind").unwrap_or_default().to_string();
    if !CONCEPT_KINDS.contains(&kind.as_str()) {
        let got = if kind.is_empty() { "none" } else { &kind };
        return Err(Fail::Usage(format!(
            "--kind must be {}, got {got}",
            CONCEPT_KINDS.join(" or ")
        )));
    }
    let body = required(&values, &CONCEPT, "body")?;
    let anchors: Vec<AnchorInput> = list(&values, "anchor")
        .iter()
        .map(|text| {
            let (path, qualified_name) = parse_anchor(text);
            AnchorInput {
                path,
                qualified_name,
            }
        })
        .collect();
    if anchors.is_empty() {
        return Err(Fail::Usage(
            "concept set needs at least one --anchor <path[#Qualified.name]>".into(),
        ));
    }
    let mut input = ConceptInput {
        name,
        kind,
        body,
        anchors,
        design_page: values.text("design-page").map(str::to_string),
    };
    write(&values, here, |db, checked| {
        input.name = held_name(db, &CONCEPT, &input.name)?;
        let existed = holds(db, &CONCEPT, &input.name)?;
        let mut read = lazy_commit_reader(&here.env, &checked.repo, &checked.commit);
        let written = upsert_concept(db, &actor(), &input, &checked.commit, &mut read)
            .map_err(GraphError::from)?;
        let Some(concept) = written.concept else {
            let mut reasons: Vec<String> = written.reason.into_iter().collect();
            if !written.missing.is_empty() {
                reasons.push(format!(
                    "these anchors name no file or symbol of {}: {}",
                    checked.words(),
                    written.missing.join(", ")
                ));
            }
            if let Some(gone) = written.page_gone {
                reasons.push(format!(
                    "its design page is not at {}: {gone}",
                    checked.commit_start()
                ));
            }
            return Err(Fail::Failure(format!(
                "the concept {} was not written: {}",
                input.name,
                reasons.join("; ")
            )));
        };
        let what = format!(
            "a {} with {}",
            concept.kind,
            counted(concept.anchors.len(), "anchor", "anchors")
        );
        let line = set_line(&CONCEPT, &concept.name, existed, &what, checked);
        Ok((to_value(concept)?, line))
    })
}

fn database_set(args: &[String], here: &Here) -> Result<Out, Fail> {
    let options = [text("purpose"), texts("include"), texts("exclude")];
    let Some((values, name)) = parse(&DATABASE, "set", args, &options)? else {
        return Ok(vec![DATABASE.usage.to_string()]);
    };
    let input = DatabaseInput {
        purpose: required(&values, &DATABASE, "purpose")?,
        include: list(&values, "include"),
        exclude: Some(list(&values, "exclude")),
        name: js_trim(&name).to_string(),
    };
    write(&values, here, |db, checked| {
        let existed = holds(db, &DATABASE, &input.name)?;
        match upsert_database(db, &actor(), &input).map_err(graph_failure)? {
            Written::Database { database } => {
                let what = format!("the statements in {}", database.include.join(", "));
                let line = set_line(&DATABASE, &database.name, existed, &what, checked);
                Ok((to_value(database)?, line))
            }
            Written::Refused { reason } => Err(Fail::Failure(reason)),
            Written::Area { .. } | Written::Removed { .. } => {
                Err(failure("the write answered no database"))
            }
        }
    })
}
