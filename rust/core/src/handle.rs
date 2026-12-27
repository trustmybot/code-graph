//! The graph database handle a host holds: `GraphHandle`, one rusqlite connection the addon owns,
//! on which the host runs its own SQL and every export it hands the handle runs its reads and writes
//! (docs/RUST_MIGRATION.md, "One SQLite library per process"). A host never opens graph.db with a
//! SQLite library of its own: two SQLite libraries in one process share the process's POSIX locks
//! without knowing of each other, so one library's close drops the locks the other holds.
use crate::{Js, js_error};
use code_graph_read::{Graph, LookupError, SharedGraph};
use napi::bindgen_prelude::{
    BigInt, Either4, Error, External, FromNapiRef, FromNapiValue, Result, Status, TypeName,
    Uint8Array, ValidateNapiValue, ValueType,
};
use napi::sys;
use napi_derive::napi;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, OpenFlags, Statement};
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

/// How long a write handle waits on another connection's lock, as the TypeScript open set it.
const BUSY_TIMEOUT_MS: u64 = 30_000;

/// A value the addon hands JavaScript as an opaque external, `External<P>`, and takes back as a
/// clone of `P`, a counted pointer: the value lives while JavaScript or a call holds it, so no
/// export reads it through a pointer whose lifetime no owner holds. napi refuses an external that
/// is not an `External<P>` this addon made. The addon defines no JavaScript class: napi's class
/// glue, generated in this crate, unwraps each instance to a raw pointer and dereferences it.
pub struct Held<P>(pub P);

impl<P> Held<P> {
    /// `pointer` as JavaScript receives it.
    pub fn external(pointer: P) -> External<P> {
        External::new(pointer)
    }
}

impl<P> TypeName for Held<P> {
    fn type_name() -> &'static str {
        "External"
    }

    fn value_type() -> ValueType {
        ValueType::External
    }
}

impl<P> ValidateNapiValue for Held<P> {}

impl<P: Clone + 'static> FromNapiValue for Held<P> {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        // SAFETY: `env` and `value` are the live arguments napi hands the export; napi checks the
        // external is an `External<P>` this addon made before it lends it.
        let external = unsafe { External::<P>::from_napi_ref(env, value)? };
        Ok(Held(P::clone(external)))
    }
}

/// graph.db held open for one host, as JavaScript holds it: the connection its SQL and the exports
/// given it run on.
pub type GraphHandle = Held<Arc<SharedGraph>>;

/// One value bound to a statement's parameter: a number, a string, bytes, a bigint, or null.
pub type Param = Option<Either4<f64, String, Uint8Array, BigInt>>;

/// One value of a row: a number (an integer or a real), a string, bytes, or null.
pub type Cell = Option<napi::bindgen_prelude::Either3<f64, String, Uint8Array>>;

/// What a statement that writes changed: `{ changes, lastInsertRowid }`, as bun:sqlite's `Changes`.
#[napi(object)]
pub struct Changes {
    pub changes: f64,
    pub last_insert_rowid: f64,
}

/// The rows a statement answered, each a list of cells in the order of `columns`.
#[napi(object)]
pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
}

/// What a statement takes and answers: its parameters by position, each its name (`$x`, `:x`, `@x`,
/// `?1`) or null for a bare `?`, its columns, and whether it leaves the database as it is.
#[napi(object)]
pub struct StatementShape {
    pub parameters: Vec<Option<String>>,
    pub columns: Vec<String>,
    pub readonly: bool,
}

fn bind(statement: &mut Statement<'_>, params: Vec<Param>) -> Result<()> {
    let expected = statement.parameter_count();
    if params.len() != expected {
        return Err(Error::new(
            Status::InvalidArg,
            format!(
                "the statement takes {expected} values, but {} were given",
                params.len()
            ),
        ));
    }
    for (index, param) in params.into_iter().enumerate() {
        let value = match param {
            None => Value::Null,
            Some(Either4::A(number)) => number_value(number),
            Some(Either4::B(text)) => Value::Text(text),
            Some(Either4::C(bytes)) => Value::Blob(bytes.to_vec()),
            Some(Either4::D(big)) => {
                let (value, lossless) = big.get_i64();
                if !lossless {
                    return Err(Error::new(
                        Status::InvalidArg,
                        format!(
                            "the bigint bound to parameter {} is outside 64 bits",
                            index + 1
                        ),
                    ));
                }
                Value::Integer(value)
            }
        };
        statement
            .raw_bind_parameter(index + 1, value)
            .map_err(failure)?;
    }
    Ok(())
}

/// A JavaScript number as SQLite stores it: a whole number within 64 bits as an integer, else a real.
fn number_value(number: f64) -> Value {
    if number.fract() == 0.0 && number.abs() < 9_007_199_254_740_992.0 {
        Value::Integer(number as i64)
    } else {
        Value::Real(number)
    }
}

fn cell(value: ValueRef<'_>) -> Result<Cell> {
    use napi::bindgen_prelude::Either3;
    Ok(match value {
        ValueRef::Null => None,
        ValueRef::Integer(n) => Some(Either3::A(n as f64)),
        ValueRef::Real(r) => Some(Either3::A(r)),
        ValueRef::Text(text) => Some(Either3::B(
            String::from_utf8(text.to_vec()).map_err(failure)?,
        )),
        ValueRef::Blob(bytes) => Some(Either3::C(Uint8Array::from(bytes.to_vec()))),
    })
}

/// Runs `sql` with `params` on `db` and answers its rows, only the first when `first`.
fn rows_of(db: &Connection, sql: &str, params: Vec<Param>, first: bool) -> Result<Rows> {
    let mut statement = db.prepare_cached(sql).map_err(failure)?;
    bind(&mut statement, params)?;
    let columns: Vec<String> = statement.column_names().map(String::from).collect();
    let mut answered = Vec::new();
    let mut rows = statement.raw_query();
    while let Some(row) = rows.next().map_err(failure)? {
        let mut cells = Vec::with_capacity(columns.len());
        for index in 0..columns.len() {
            cells.push(cell(row.get_ref(index).map_err(failure)?)?);
        }
        answered.push(cells);
        if first {
            break;
        }
    }
    Ok(Rows {
        columns,
        rows: answered,
    })
}

/// The path the graph file was opened at.
#[napi(js_name = "connectionFilename")]
pub fn connection_filename(handle: GraphHandle) -> String {
    handle.0.file().to_string()
}

/// Whether a transaction is open on the connection; false once it is closed.
#[napi(js_name = "connectionInTransaction")]
pub fn connection_in_transaction(handle: GraphHandle) -> bool {
    handle
        .0
        .with(|graph| !graph.connection().is_autocommit())
        .unwrap_or(false)
}

/// Whether the connection is still open.
#[napi(js_name = "connectionIsOpen")]
pub fn connection_is_open(handle: GraphHandle) -> bool {
    handle.0.is_open()
}

/// Runs `sql`, one statement or several, binding nothing, and answers what the last one changed.
#[napi(js_name = "connectionExec")]
pub fn connection_exec(handle: GraphHandle, sql: String) -> Result<Changes> {
    on_shared(&handle.0, |db| {
        db.execute_batch(&sql).map_err(failure)?;
        Ok(Changes {
            changes: db.changes() as f64,
            last_insert_rowid: db.last_insert_rowid() as f64,
        })
    })
}

/// Runs the one statement `sql` with `params` bound by position, and answers what it changed.
#[napi(js_name = "connectionRun")]
pub fn connection_run(handle: GraphHandle, sql: String, params: Vec<Param>) -> Result<Changes> {
    on_shared(&handle.0, |db| {
        let mut statement = db.prepare_cached(&sql).map_err(failure)?;
        bind(&mut statement, params)?;
        // Stepped to its end as bun:sqlite's run steps it: a statement that answers rows, such
        // as a pragma that sets and answers a value, runs as well as one that answers none.
        let mut rows = statement.raw_query();
        while rows.next().map_err(failure)?.is_some() {}
        drop(rows);
        Ok(Changes {
            changes: db.changes() as f64,
            last_insert_rowid: db.last_insert_rowid() as f64,
        })
    })
}

/// Runs the one statement `sql` with `params` bound by position, and answers its rows: only the
/// first when `first`.
#[napi(js_name = "connectionQuery")]
pub fn connection_query(
    handle: GraphHandle,
    sql: String,
    params: Vec<Param>,
    first: Option<bool>,
) -> Result<Rows> {
    on_shared(&handle.0, |db| {
        rows_of(db, &sql, params, first.unwrap_or(false))
    })
}

/// The parameters and columns of the one statement `sql`, refused when it does not compile.
#[napi(js_name = "connectionShape")]
pub fn connection_shape(handle: GraphHandle, sql: String) -> Result<StatementShape> {
    on_shared(&handle.0, |db| {
        let statement = db.prepare_cached(&sql).map_err(failure)?;
        let parameters = (1..=statement.parameter_count())
            .map(|index| statement.parameter_name(index).map(String::from))
            .collect();
        let columns = statement.column_names().map(String::from).collect();
        Ok(StatementShape {
            parameters,
            columns,
            readonly: statement.readonly(),
        })
    })
}

/// Closes the connection; closing it again does nothing.
#[napi(js_name = "connectionClose")]
pub fn connection_close(handle: GraphHandle) -> Result<()> {
    handle.0.close().map_err(js_error)
}

/// Runs `work` on the shared graph's connection, refused once the handle is closed.
fn on_shared<T>(
    shared: &SharedGraph,
    work: impl FnOnce(&mut Connection) -> Result<T>,
) -> Result<T> {
    shared
        .with(|graph| work(graph.connection()))
        .map_err(js_error)?
}

/// Opens the graph file at `file` as a handle. For writing (the default) it is made or upgraded as
/// `program` (code-graph when absent) and waits 30 seconds on a lock; any other program is a host,
/// which marks the file and re-checks what that leaves due from the git repo at `repo_dir`
/// (`open_graph_db_at`). Read-only, it is opened
/// read-write without create and made query-only, waiting `busy_timeout_ms` on a lock: a SQLite
/// read-only connection cannot open a WAL file whose -wal and -shm files are absent.
#[napi(js_name = "openGraphConnection")]
pub fn open_graph_connection(
    file: String,
    program: Option<String>,
    read_only: Option<bool>,
    busy_timeout_ms: Option<u32>,
    repo_dir: Option<String>,
) -> Result<External<Arc<SharedGraph>>> {
    crate::forget_stale_graph(&file);
    let db = if read_only.unwrap_or(false) {
        let db = Connection::open_with_flags(
            &file,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|error| failure(format!("could not open the code graph at {file}: {error}")))?;
        let wait = busy_timeout_ms.map_or(BUSY_TIMEOUT_MS, u64::from);
        db.busy_timeout(Duration::from_millis(wait))
            .map_err(failure)?;
        db.pragma_update(None, "query_only", "ON")
            .map_err(failure)?;
        db
    } else {
        let writer = program.as_deref().unwrap_or(code_graph_read::PROGRAM_NAME);
        let env = code_graph_tools::ProcessEnv::now();
        let db = code_graph_build::database::open_graph_db_at(
            Path::new(&file),
            writer,
            repo_dir.as_deref().map(|dir| (&env, dir)),
        )
        .map_err(failure)?;
        let wait = busy_timeout_ms.map_or(BUSY_TIMEOUT_MS, u64::from);
        db.busy_timeout(Duration::from_millis(wait))
            .map_err(failure)?;
        db
    };
    let graph = Graph::on(&file, db).map_err(js_error)?;
    Ok(GraphHandle::external(Arc::new(SharedGraph::new(graph))))
}

/// A plain connection to the SQLite file at `file`, on the addon's own SQLite library: no schema
/// made or upgraded and no pragma set, for the tests that write a graph of an older schema or read
/// one as it lies (docs/RUST_MIGRATION.md, "One SQLite library per process"). With `create`, makes
/// a missing file; read-only, opens it read-only.
#[napi(js_name = "openSqliteConnection")]
pub fn open_sqlite_connection(
    file: String,
    create: Option<bool>,
    read_only: Option<bool>,
) -> Result<External<Arc<SharedGraph>>> {
    crate::forget_stale_graph(&file);
    let mut flags = OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI;
    if read_only.unwrap_or(false) {
        flags |= OpenFlags::SQLITE_OPEN_READ_ONLY;
    } else {
        flags |= OpenFlags::SQLITE_OPEN_READ_WRITE;
        if create.unwrap_or(true) {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
    }
    let db = Connection::open_with_flags(&file, flags)
        .map_err(|error| failure(format!("could not open {file}: {error}")))?;
    let graph = Graph::on(&file, db).map_err(js_error)?;
    Ok(GraphHandle::external(Arc::new(SharedGraph::new(graph))))
}

/// The graph an export is given: the path of a graph file, or a handle the host holds open.
#[derive(Clone)]
pub enum GraphRef {
    Path(String),
    Handle(Arc<SharedGraph>),
}

impl TypeName for GraphRef {
    fn type_name() -> &'static str {
        "External | string"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for GraphRef {}

impl FromNapiValue for GraphRef {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        let mut kind = 0;
        // SAFETY: `env` and `value` are the live arguments napi hands the export.
        unsafe {
            napi::bindgen_prelude::check_status!(
                sys::napi_typeof(env, value, &mut kind),
                "could not read the type of the graph argument"
            )?;
            if kind == sys::ValueType::napi_string {
                return Ok(GraphRef::Path(String::from_napi_value(env, value)?));
            }
            if kind != sys::ValueType::napi_external {
                return Err(Error::new(
                    Status::InvalidArg,
                    "the graph must be a path or a graph database opened by openGraphDb",
                ));
            }
            let handle = GraphHandle::from_napi_value(env, value)?;
            Ok(GraphRef::Handle(handle.0))
        }
    }
}

impl GraphRef {
    /// The path of the graph file.
    pub fn file(&self) -> &str {
        match self {
            GraphRef::Path(file) => file,
            GraphRef::Handle(shared) => shared.file(),
        }
    }

    /// Runs `work` on the graph's connection: the handle's own, inside whatever transaction its host
    /// holds, or one `open` opens at the path for this call.
    pub fn on<T>(
        &self,
        open: impl FnOnce(&str) -> Result<Connection>,
        work: impl FnOnce(&mut Connection) -> Result<T>,
    ) -> Result<T> {
        match self {
            GraphRef::Path(file) => work(&mut open(file)?),
            GraphRef::Handle(shared) => on_shared(shared, work),
        }
    }

    /// Runs `write` on the graph's connection as `on` does, in a transaction of its own: an
    /// immediate one, committed when it succeeds, or a savepoint inside the host's open transaction,
    /// released when it succeeds. A failed write is rolled back, and its error answered.
    pub fn write<T>(
        &self,
        open: impl FnOnce(&str) -> Result<Connection>,
        write: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        self.on(open, |db| in_write(db, write))
    }

    /// Runs `lookup` on the graph, the handle's own or the one kept open at the path, and hands its
    /// answer over.
    pub fn read<T: Serialize>(
        &self,
        lookup: impl FnOnce(&Graph) -> std::result::Result<T, LookupError>,
    ) -> Result<Js<T>> {
        match self {
            GraphRef::Path(file) => crate::with_graph_at(file, lookup),
            GraphRef::Handle(shared) => shared
                .with(|graph| lookup(graph))
                .and_then(|answer| answer)
                .map(Js)
                .map_err(js_error),
        }
    }
}

/// Runs `write` on `db` in a transaction of its own, as `GraphRef::write` says.
pub(crate) fn in_write<T>(
    db: &Connection,
    write: impl FnOnce(&Connection) -> Result<T>,
) -> Result<T> {
    let outermost = db.is_autocommit();
    let (begin, end, undo) = if outermost {
        ("BEGIN IMMEDIATE", "COMMIT", "ROLLBACK")
    } else {
        (
            "SAVEPOINT code_graph_write",
            "RELEASE code_graph_write",
            "ROLLBACK TO code_graph_write; RELEASE code_graph_write",
        )
    };
    db.execute_batch(begin).map_err(failure)?;
    let done = write(db).and_then(|answer| {
        db.execute_batch(end).map_err(failure)?;
        Ok(answer)
    });
    if done.is_err() && (!outermost || !db.is_autocommit()) {
        // The write's own error is the one to answer; a failed rollback leaves nothing more to say.
        let _ = db.execute_batch(undo);
    }
    done
}

/// Keeps graph.db's `-wal` and `-shm` files when its last connection closes (SQLite's
/// `SQLITE_FCNTL_PERSIST_WAL`), set on every connection the addon's SQLite library opens. Without
/// them, a reader that opens the file read-only, as another program on the machine may, cannot open
/// a WAL file at all. macOS's own SQLite keeps them by default, and graph.db was made with it before
/// the addon's library was its only one in the process.
unsafe extern "C" fn persist_wal(
    db: *mut rusqlite::ffi::sqlite3,
    _error: *mut *mut std::os::raw::c_char,
    _api: *const rusqlite::ffi::sqlite3_api_routines,
) -> std::os::raw::c_int {
    let mut on: std::os::raw::c_int = 1;
    // SAFETY: SQLite calls an auto-extension with a connection it has just opened, whose main
    // database is open; the file control only sets a flag on that database's file.
    unsafe {
        rusqlite::ffi::sqlite3_file_control(
            db,
            c"main".as_ptr(),
            rusqlite::ffi::SQLITE_FCNTL_PERSIST_WAL,
            (&raw mut on).cast(),
        );
    }
    // With a size limit, the last close truncates the kept -wal file to empty, never leaving frames
    // in it: a file left with frames would turn a graph whose journal mode was set back to DELETE
    // into WAL again at its next open.
    // SAFETY: the statement is a constant, run on the connection SQLite gave.
    unsafe {
        rusqlite::ffi::sqlite3_exec(
            db,
            c"PRAGMA journal_size_limit = 0".as_ptr(),
            None,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
    }
    rusqlite::ffi::SQLITE_OK
}

/// Registers `persist_wal` once for every connection the library opens after it.
pub fn keep_wal_files() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    // SAFETY: `persist_wal` has the entry point's signature and only sets a file control.
    ONCE.call_once(|| unsafe {
        rusqlite::ffi::sqlite3_auto_extension(Some(persist_wal));
    });
}

#[napi_derive::module_init]
fn init() {
    keep_wal_files();
}
