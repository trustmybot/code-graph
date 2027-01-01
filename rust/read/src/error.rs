//! Why a lookup has no answer, in the words the TypeScript twin throws, and of what kind: a bad
//! argument (an unknown area, a k that is no whole number) or a failure (a refused graph, a failed read).
use std::fmt;

/// Why work on a graph file failed: the message the user reads and, when it was SQLite that failed,
/// the result code it gave, so a caller tells a damaged file by the code and never by the words.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphError {
    pub message: String,
    /// SQLite's extended result code, `SQLITE_CORRUPT` too for a value only damage can have made;
    /// `None` when the failure is not SQLite's.
    sqlite_code: Option<i32>,
}

impl GraphError {
    /// The failure `error`, worded as `message`.
    pub fn of(message: impl Into<String>, error: &rusqlite::Error) -> Self {
        let sqlite_code = match error {
            rusqlite::Error::SqlInputError { error, .. } => Some(error),
            other => other.sqlite_error(),
        };
        let sqlite_code = sqlite_code.map(|error| error.extended_code.get());
        Self {
            message: message.into(),
            sqlite_code: sqlite_code
                .or_else(|| is_no_text(error).then_some(rusqlite::ffi::SQLITE_CORRUPT)),
        }
    }

    /// The failure `message`, of a stored value that only damage to the file can have made.
    pub fn damage(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            sqlite_code: Some(rusqlite::ffi::SQLITE_CORRUPT),
        }
    }

    /// The same failure, worded as `message`.
    pub fn worded(self, message: String) -> Self {
        Self { message, ..self }
    }

    /// SQLite's primary result code, which an extended one holds in its low byte.
    fn primary_code(&self) -> Option<i32> {
        self.sqlite_code.map(|code| code & 0xff)
    }

    /// Whether SQLite found the file damaged, or no database at all.
    pub fn is_damage(&self) -> bool {
        matches!(
            self.primary_code(),
            Some(rusqlite::ffi::SQLITE_CORRUPT | rusqlite::ffi::SQLITE_NOTADB)
        )
    }

    /// Whether SQLite could not run a statement as written, the code a missing table gives too.
    pub fn is_statement_error(&self) -> bool {
        self.primary_code() == Some(rusqlite::ffi::SQLITE_ERROR)
    }

    /// Whether the failure is SQLite's.
    pub fn is_sqlite(&self) -> bool {
        self.sqlite_code.is_some()
    }
}

/// Whether a text read from the file is no UTF-8. SQLite does not check that, and a graph is only ever
/// given UTF-8, so its bytes were overwritten.
fn is_no_text(error: &rusqlite::Error) -> bool {
    match error {
        rusqlite::Error::Utf8Error(..) => true,
        rusqlite::Error::FromSqlConversionFailure(_, _, cause) => cause.is::<std::str::Utf8Error>(),
        _ => false,
    }
}

impl From<rusqlite::Error> for GraphError {
    fn from(error: rusqlite::Error) -> Self {
        Self::of(error.to_string(), &error)
    }
}

impl From<String> for GraphError {
    fn from(message: String) -> Self {
        Self {
            message,
            sqlite_code: None,
        }
    }
}

impl From<LookupError> for GraphError {
    fn from(error: LookupError) -> Self {
        Self {
            message: error.message,
            sqlite_code: error.sqlite_code,
        }
    }
}

impl From<GraphError> for String {
    fn from(error: GraphError) -> Self {
        error.message
    }
}

impl fmt::Display for GraphError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for GraphError {}

/// The kind of a lookup's refusal: the Node-API layer throws an `InvalidArg` or a `GenericFailure` for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorKind {
    InvalidArg,
    Failure,
}

/// A lookup's refusal: its kind, the message the user reads, and SQLite's result code as in
/// `GraphError`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LookupError {
    pub kind: ErrorKind,
    pub message: String,
    sqlite_code: Option<i32>,
}

impl LookupError {
    /// A bad argument, such as an area the graph lacks.
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::InvalidArg,
            message: message.into(),
            sqlite_code: None,
        }
    }

    /// A refusal or failure that is not the argument's fault.
    pub fn failure(message: impl Into<String>) -> Self {
        Self {
            kind: ErrorKind::Failure,
            message: message.into(),
            sqlite_code: None,
        }
    }

    /// A failed read of the graph at `db_file`.
    pub fn read(db_file: &str, error: rusqlite::Error) -> Self {
        let message = format!("could not read the code graph {db_file}: {error}");
        let GraphError {
            message,
            sqlite_code,
        } = GraphError::of(message, &error);
        Self {
            kind: ErrorKind::Failure,
            message,
            sqlite_code,
        }
    }
}

impl fmt::Display for LookupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LookupError {}
