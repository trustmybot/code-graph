//! Why a lookup has no answer, in the words the TypeScript twin throws, and of what kind: a bad
//! argument (an unknown area, a k that is no whole number) or a failure (a refused graph, a failed read).
use std::fmt;

/// The kind of a lookup's refusal: the Node-API layer throws an `InvalidArg` or a `GenericFailure` for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    InvalidArg,
    Failure,
}

/// A lookup's refusal: its kind and the message the user reads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LookupError {
    pub kind: ErrorKind,
    pub message: String,
}

impl LookupError {
    /// A bad argument, such as an area the graph lacks.
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::InvalidArg,
            message: message.into(),
        }
    }

    /// A refusal or failure that is not the argument's fault.
    pub fn failure(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::Failure,
            message: message.into(),
        }
    }

    /// A failed read of the graph at `db_file`.
    pub fn read(db_file: &str, error: rusqlite::Error) -> Self {
        Self::failure(format!("could not read the code graph {db_file}: {error}"))
    }
}

impl fmt::Display for LookupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LookupError {}
