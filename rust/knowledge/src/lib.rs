//! The knowledge re-check a build runs after writing a commit's base layer, the twin of
//! src/knowledge: each area and each placement checked against the base layer's files and symbols
//! (`recheckAreas`), each concept's anchors and design page (`recheckConcepts`), and the one rule
//! that says which files are test files (`testFilesOf`). Each writes the rows its TypeScript twin
//! writes, on a connection the caller holds, inside the caller's transaction.
pub mod areas;
mod clock;
pub mod concepts;
pub mod databases;
pub mod diagrams;
pub mod markdown;
pub mod plan;
pub mod writes;

pub use areas::{ensure_tests_area, recheck_areas, test_files_of};
pub use concepts::{parse_anchor, recheck_concepts};
pub use markdown::{anchors_of, prose_lines, slugify};

/// The layer of the base branch: `BASE_LAYER` in src/database/db.ts.
pub const BASE_LAYER: &str = "base";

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

/// A commit's first twelve characters, as a re-check's reasons name it: `commit.slice(0, 12)`.
fn short_commit(commit: &str) -> String {
    commit.chars().take(12).collect()
}
