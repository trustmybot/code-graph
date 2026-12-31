//! The knowledge, tooling and git exports of src/index.ts that had no Rust twin yet
//! (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): the area helpers, the database
//! diagrams, the git source, `stillBuiltWith` and the small helpers. Each answers what its
//! TypeScript twin answers; an object crosses as JSON text its wrapper in src/native parses, and a
//! filter the TypeScript gives as a function is a handle the export its wrapper calls is given.
use crate::handle::{GraphRef, Held};
use code_graph_build::git_source;
use code_graph_build::languages::LANGUAGES;
use code_graph_build::tool_edges::still_built_with;
use code_graph_knowledge::databases::{NamedDatabase, database_of_path};
use code_graph_knowledge::diagrams::{
    DatabaseDiagram, database_diagram, database_overview, diagram_mermaid,
};
use code_graph_read::areas::{AreaFilter, AreaFilterError};
use code_graph_read::{area_list, concepts, duplicates};
use code_graph_tools::{
    CopyPlaces, PROGRAM_NAME, ProcessEnv, REASON_NOT_STATED, UNRESOLVED_REASONS, kit,
};
use napi::bindgen_prelude::{Error, External, Result, Status};
use napi_derive::napi;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

fn failure(error: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, error.to_string())
}

fn invalid(what: &str, error: impl std::fmt::Display) -> Error {
    Error::new(
        Status::InvalidArg,
        format!("{what} must be JSON of its shape: {error}"),
    )
}

fn json<T: Serialize + ?Sized>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(failure)
}

/// The graph at `db_file`, opened to read; a missing file is refused.
fn open(db_file: &str) -> Result<Connection> {
    crate::forget_stale_graph(db_file);
    let db = Connection::open_with_flags(
        db_file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| {
        failure(format!(
            "could not open the code graph at {db_file}: {error}"
        ))
    })?;
    db.busy_timeout(Duration::from_secs(5)).map_err(failure)?;
    Ok(db)
}

// The area helpers.

/// The area filters of a search over the graph it was built on: `areaFilter`'s predicate over
/// paths and `symbolAreaFilter`'s over symbols.
pub struct NativeAreaFilter {
    filter: AreaFilter,
    /// The graph the filter reads symbols' areas from: its handle, or the path it opened `own` at.
    db: GraphRef,
    own: Option<Connection>,
    layer: String,
}

/// An area filter as JavaScript holds it.
pub type AreaFilterHandle = Held<Rc<NativeAreaFilter>>;

/// Whether the file at `path` stays by `filter`, as `areaFilter`'s predicate answers.
#[napi(js_name = "areaFilterKeepsPath")]
pub fn area_filter_keeps_path(filter: AreaFilterHandle, path: String) -> bool {
    filter.0.filter.keeps_path(&path)
}

/// Whether the symbol stays by its own areas and `filter`, as `symbolAreaFilter`'s predicate answers.
#[napi(js_name = "areaFilterKeepsSymbol")]
pub fn area_filter_keeps_symbol(
    filter: AreaFilterHandle,
    path: String,
    qualified_name: String,
) -> Result<bool> {
    let filter = &filter.0;
    let keeps = |db: &Connection| {
        filter
            .filter
            .keeps_symbol(db, &filter.layer, &path, &qualified_name)
            .map_err(failure)
    };
    match &filter.own {
        Some(db) => keeps(db),
        None => filter.db.on(open, |db| keeps(db)),
    }
}

/// The filter of `area` (with its nested areas) and `skip` over `layer` of the graph `db`,
/// or null when neither is asked: `areaFilter` and `symbolAreaFilter`. An area the graph lacks is
/// refused in the words of `UnknownAreaError`.
#[napi(js_name = "areaFilter")]
pub fn area_filter(
    db: GraphRef,
    layer: String,
    area: Option<String>,
    skip: Option<Vec<String>>,
) -> Result<Option<External<Rc<NativeAreaFilter>>>> {
    let skip = skip.unwrap_or_default();
    let made = |conn: &Connection| match AreaFilter::new(conn, &layer, area.as_deref(), &skip) {
        Ok(filter) => Ok(filter),
        Err(AreaFilterError::UnknownArea(message)) => Err(failure(message)),
        Err(AreaFilterError::Read(error)) => Err(failure(error)),
    };
    let (filter, own) = match &db {
        GraphRef::Path(file) => {
            let conn = open(file)?;
            (made(&conn)?, Some(conn))
        }
        GraphRef::Handle(_) => (db.on(open, |conn| made(conn))?, None),
    };
    Ok(filter.map(|filter| {
        AreaFilterHandle::external(Rc::new(NativeAreaFilter {
            filter,
            db,
            own,
            layer,
        }))
    }))
}

/// `placementText(placement)`: `path#QualifiedName`.
#[napi(js_name = "placementText")]
pub fn placement_text(path: String, qualified_name: String) -> String {
    format!("{path}#{qualified_name}")
}

/// `conceptsOn(db, paths)` on the graph `db`, as JSON text.
#[napi(js_name = "conceptsOn")]
pub fn concepts_on(db: GraphRef, paths: Vec<String>) -> Result<String> {
    db.on(open, |db| {
        json(&concepts::concepts_on(db, &paths).map_err(failure)?)
    })
}

/// `getArea(db, idOrName)` on the graph `db`, as JSON text: the area or null.
#[napi(js_name = "getArea")]
pub fn get_area(db: GraphRef, id_or_name: String) -> Result<String> {
    db.on(open, |db| {
        json(&area_list::area_answer(db, &id_or_name).map_err(failure)?)
    })
}

/// A named database as `databaseOfPath` reads it: its name and patterns; the rest is not asked.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DatabaseGiven {
    #[serde(default)]
    id: String,
    name: String,
    #[serde(default)]
    purpose: String,
    include: Vec<String>,
    exclude: Vec<String>,
    #[serde(default)]
    updated_at: String,
}

/// What `databaseOfPath` answers for a path: the database that holds its statements, if any.
type OwnerOf = Box<dyn FnMut(&str) -> Option<String>>;

/// `databaseOfPath(databases)`'s function: the database each path's statements belong to.
pub struct NativeDatabaseOwner {
    owner_of: RefCell<OwnerOf>,
}

/// A database owner as JavaScript holds it.
pub type DatabaseOwnerHandle = Held<Rc<NativeDatabaseOwner>>;

/// The database whose statements the file at `path` holds by `owner`, or null.
#[napi(js_name = "databaseOwnerOf")]
pub fn database_owner_of(owner: DatabaseOwnerHandle, path: String) -> Option<String> {
    (owner.0.owner_of.borrow_mut())(&path)
}

/// `databaseOfPath(databases)`, the databases as JSON text of `NamedDatabase[]`.
#[napi(js_name = "databaseOfPath")]
pub fn database_of_path_export(databases: String) -> Result<External<Rc<NativeDatabaseOwner>>> {
    let given: Vec<DatabaseGiven> =
        serde_json::from_str(&databases).map_err(|error| invalid("databases", error))?;
    let databases: Vec<NamedDatabase> = given
        .into_iter()
        .map(|d| NamedDatabase {
            id: d.id,
            name: d.name,
            purpose: d.purpose,
            include: d.include,
            exclude: d.exclude,
            updated_at: d.updated_at,
        })
        .collect();
    Ok(DatabaseOwnerHandle::external(Rc::new(
        NativeDatabaseOwner {
            owner_of: RefCell::new(Box::new(database_of_path(&databases))),
        },
    )))
}

// The database diagrams.

/// `databaseDiagram(db, layer, database)` on the graph `db`, as JSON text; a name no
/// database has is refused in the words of `UnknownDatabaseError`.
#[napi(js_name = "databaseDiagram")]
pub fn database_diagram_export(
    db: GraphRef,
    layer: String,
    database: Option<String>,
) -> Result<String> {
    db.on(open, |db| {
        json(&database_diagram(db, &layer, database.as_deref()).map_err(failure)?)
    })
}

/// `databaseOverview(db, layer)` on the graph `db`, as JSON text.
#[napi(js_name = "databaseOverview")]
pub fn database_overview_export(db: GraphRef, layer: String) -> Result<String> {
    db.on(open, |db| {
        json(&database_overview(db, &layer).map_err(failure)?)
    })
}

/// `diagramMermaid(diagram)`, the diagram as JSON text of `DatabaseDiagram`.
#[napi(js_name = "diagramMermaid")]
pub fn diagram_mermaid_export(diagram: String) -> Result<String> {
    let diagram: DatabaseDiagram =
        serde_json::from_str(&diagram).map_err(|error| invalid("diagram", error))?;
    Ok(diagram_mermaid(&diagram))
}

// The git source.

/// `resolveCommit(repoDir, ref)`: the commit a ref names, or null.
#[napi(js_name = "resolveCommit")]
pub fn resolve_commit(repo_dir: String, reference: String) -> Option<String> {
    git_source::resolve_commit(&ProcessEnv::now(), &repo_dir, &reference)
}

/// `hasNoCommit(repoDir)`: whether the repository has no commit yet.
#[napi(js_name = "hasNoCommit")]
pub fn has_no_commit(repo_dir: String) -> bool {
    git_source::has_no_commit(&ProcessEnv::now(), &repo_dir)
}

/// `baseCommit(repoDir, baseBranch)`: the newest commit of the base branch, or null.
#[napi(js_name = "baseCommit")]
pub fn base_commit(repo_dir: String, base_branch: String) -> Option<String> {
    git_source::base_commit(&ProcessEnv::now(), &repo_dir, &base_branch)
}

// The tooling.

/// An environment given as JSON text of a string record, a key whose value is not a string left
/// out; this process's when absent.
fn env_of(env: Option<String>) -> Result<ProcessEnv> {
    match env {
        Some(text) => {
            let all: HashMap<String, Option<String>> =
                serde_json::from_str(&text).map_err(|error| invalid("env", error))?;
            Ok(all
                .into_iter()
                .filter_map(|(key, value)| Some((key, value?)))
                .collect::<HashMap<_, _>>()
                .into())
        }
        None => Ok(ProcessEnv::now()),
    }
}

/// `stillBuiltWith(repoDir, recorded, places)`, `places` as JSON text of `CopyPlaces`; when absent,
/// the machine's places of code-graph in `env` (JSON text of a string record, this process's when
/// absent), as `machinePlaces()` reads them. `typescript_script` is the TypeScript compiler's process
/// script, as `buildLayer` is given it. Python's tool is Pyrefly here, where the TypeScript
/// build's is pyright (docs/RUST_MIGRATION.md, "Step 3: the build, by type").
#[napi(js_name = "stillBuiltWith")]
pub fn still_built_with_export(
    repo_dir: String,
    recorded: Option<String>,
    places: Option<String>,
    env: Option<String>,
    typescript_script: Option<String>,
) -> Result<bool> {
    let places: CopyPlaces = match places {
        Some(text) => serde_json::from_str(&text).map_err(|error| invalid("places", error))?,
        // The places are those `env` names; the tools run with the process's own environment.
        None => CopyPlaces {
            env: ProcessEnv::now(),
            ..kit::machine_places(&env_of(env)?, PROGRAM_NAME)
        },
    };
    Ok(still_built_with(
        &repo_dir,
        recorded.as_deref(),
        &places,
        typescript_script.as_deref(),
    ))
}

/// `STATE_FOLDER_NAMES`: every name code-graph uses directly in a state folder.
#[napi(js_name = "stateFolderNames")]
pub fn state_folder_names() -> Vec<&'static str> {
    code_graph_tools::STATE_FOLDER_NAMES.to_vec()
}

/// `installsOff(stateDir)`: whether the machine's tool settings turn installs off.
#[napi(js_name = "installsOff")]
pub fn installs_off(state_dir: String) -> bool {
    code_graph_tools::installs_off(&state_dir)
}

/// `programStateDir(name, env, platform)`, `env` as JSON text of a string record; each defaults as
/// the TypeScript's does: code-graph, this process's environment and its platform.
#[napi(js_name = "programStateDir")]
pub fn program_state_dir(
    name: Option<String>,
    env: Option<String>,
    platform: Option<String>,
) -> Result<String> {
    let env = env_of(env)?;
    Ok(kit::program_state_dir(
        name.as_deref().unwrap_or(PROGRAM_NAME),
        &env,
        platform.as_deref().unwrap_or(kit::platform()),
    ))
}

// The small helpers.

/// `isUnresolvedCallReason(reason)`: whether an unresolved call can have this reason.
#[napi(js_name = "isUnresolvedCallReason")]
pub fn is_unresolved_call_reason(reason: String) -> bool {
    reason == REASON_NOT_STATED || UNRESOLVED_REASONS.contains(&reason.as_str())
}

/// `normalizeSignature(signature, lang)`, `lang` "" when absent.
#[napi(js_name = "normalizeSignature")]
pub fn normalize_signature(signature: String, lang: Option<String>) -> Option<String> {
    duplicates::normalize_signature(&signature, lang.as_deref().unwrap_or(""))
}

/// `languageNamed(name)` by the fields that choose a module's files, as JSON text: `{ name,
/// linguist, endings, dialects? }`, or null. A module's grammar, tool and functions stay in its
/// language's crate.
#[napi(js_name = "languageNamed")]
pub fn language_named(name: String) -> Result<String> {
    json(&LANGUAGES.iter().find(|module| module.name == name))
}
