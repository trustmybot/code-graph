//! The knowledge re-check a build runs after writing a commit's base layer, or a checkout's layer in
//! a graph that holds no host's base layer: each area and each placement checked against that layer's files and symbols
//! (`recheckAreas`), each concept's anchors and design page (`recheckConcepts`), and the one rule
//! that says which files are test files (`testFilesOf`). Each writes the rows its TypeScript twin
//! writes, on a connection the caller holds, inside the caller's transaction.
pub mod areas;
mod clock;
pub mod concepts;
pub mod databases;
pub mod diagrams;
pub mod host_mark;
pub mod markdown;
pub mod transfer;
pub mod writes;

use code_graph_read::GraphError;
use rusqlite::{Connection, OptionalExtension};

pub use areas::{ensure_tests_area, recheck_areas, test_files_of};
pub use concepts::{parse_anchor, recheck_concepts};
pub use markdown::{anchors_of, prose_lines, slugify};

/// The layer of the base branch.
pub const BASE_LAYER: &str = "base";

/// The prefix of the layers `code-graph index` builds, one per checkout of the repo.
pub const CHECKOUT_LAYER_PREFIX: &str = "checkout:";

/// The layer the declared areas, concepts and databases are checked against. In a graph a host
/// marked (`host_mark`) that is its `base`. A `base` in an unmarked graph is one an older
/// `code-graph index` built, no host's, so there it is whichever of `base` and the checkout layers
/// was built last, as it is of the checkout layers in a marked graph with no `base` yet. `base`,
/// which holds nothing, when there is none of them.
pub fn checked_layer(db: &Connection) -> rusqlite::Result<String> {
    if host_mark::holds_hosts_base(db)? {
        return Ok(BASE_LAYER.to_string());
    }
    db.query_row(
        "SELECT layer FROM layers WHERE layer = ?1 OR substr(layer, 1, length(?2)) = ?2 ORDER BY built_at DESC, rowid DESC LIMIT 1",
        [BASE_LAYER, CHECKOUT_LAYER_PREFIX],
        |row| row.get(0),
    )
    .optional()
    .map(|layer| layer.unwrap_or_else(|| BASE_LAYER.to_string()))
}

/// Whether a build of `layer` re-checks the declared rows against it: `base` always, a checkout
/// layer unless the graph holds a host's `base`.
pub fn rechecks_after(db: &Connection, layer: &str) -> rusqlite::Result<bool> {
    Ok(layer == BASE_LAYER
        || (layer.starts_with(CHECKOUT_LAYER_PREFIX) && !host_mark::holds_hosts_base(db)?))
}

/// How a refusal names the layer a write was checked against.
fn layer_words(layer: &str) -> String {
    if layer == BASE_LAYER {
        "the base branch".to_string()
    } else {
        format!("the layer {layer}")
    }
}

/// The program that writes graph.db, as a row's author names it: `PROGRAM_NAME` in src/program.ts.
pub const PROGRAM_NAME: &str = "code-graph";

/// Why a re-check stopped: graph.db could not be read or written, or a file of the commit could not
/// be read from git. Nothing it wrote holds once the caller rolls back its transaction.
#[derive(Debug)]
pub enum RecheckError {
    Graph(rusqlite::Error),
    Git(String),
}

impl From<rusqlite::Error> for RecheckError {
    fn from(error: rusqlite::Error) -> Self {
        RecheckError::Graph(error)
    }
}

impl std::fmt::Display for RecheckError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RecheckError::Graph(error) => write!(f, "{error}"),
            RecheckError::Git(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for RecheckError {}

impl From<RecheckError> for GraphError {
    fn from(error: RecheckError) -> Self {
        match error {
            RecheckError::Graph(error) => error.into(),
            RecheckError::Git(message) => message.into(),
        }
    }
}

/// A commit's first twelve characters, as a re-check's reasons name it: `commit.slice(0, 12)`.
fn short_commit(commit: &str) -> String {
    commit.chars().take(12).collect()
}
