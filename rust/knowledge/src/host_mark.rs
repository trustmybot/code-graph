//! The mark that says a host program, such as tmb, uses a graph file beside the `code-graph`
//! command: the file's `application_id`, which SQLite keeps in the file's header, so a rebuild, a
//! cleanup and a schema upgrade leave it. A host's first open for write sets it and nothing unsets
//! it. It says whose `base` the file holds, and so what the declared rows are checked against
//! (`checked_layer`), and that the command must not upgrade the file's schema under its host.
use crate::BASE_LAYER;
use rusqlite::Connection;

/// The mark of a host's graph: "cghs".
pub const HOST: i32 = 0x6367_6873;

/// The mark of a host's graph whose concepts and areas are still to be checked against `base`:
/// "cghd". The file held `base` when it was marked, so their statuses may follow a checkout.
pub const HOST_RECHECK_DUE: i32 = 0x6367_6864;

fn application_id(db: &Connection) -> rusqlite::Result<i32> {
    db.query_row("PRAGMA application_id", [], |row| row.get(0))
}

fn set(db: &Connection, mark: i32) -> rusqlite::Result<()> {
    db.pragma_update(None, "application_id", mark)
}

/// Whether the graph is marked as a host's. Any id counts, so a mark a later version adds is never
/// read as none.
pub fn is_marked(db: &Connection) -> rusqlite::Result<bool> {
    Ok(application_id(db)? != 0)
}

/// Whether the graph's concepts and areas are still to be checked against `base` since it was marked.
pub fn recheck_is_due(db: &Connection) -> rusqlite::Result<bool> {
    Ok(application_id(db)? == HOST_RECHECK_DUE)
}

/// Marks the graph as a host's, a re-check due when it holds `base`; a marked graph is left as it
/// is. Run it in a write transaction, so no `base` is written between the two.
pub fn mark(db: &Connection) -> rusqlite::Result<()> {
    if is_marked(db)? {
        return Ok(());
    }
    set(
        db,
        if holds_base(db)? {
            HOST_RECHECK_DUE
        } else {
            HOST
        },
    )
}

/// Records that the concepts and areas were checked against `base`, in the transaction that did it;
/// a graph with no re-check due is left as it is.
pub fn recheck_done(db: &Connection) -> rusqlite::Result<()> {
    if recheck_is_due(db)? {
        set(db, HOST)?;
    }
    Ok(())
}

/// Whether the graph holds a host's `base`: the layer its declared rows are always checked against.
pub(crate) fn holds_hosts_base(db: &Connection) -> rusqlite::Result<bool> {
    Ok(is_marked(db)? && holds_base(db)?)
}

fn holds_base(db: &Connection) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM layers WHERE layer = ?1)",
        [BASE_LAYER],
        |row| row.get(0),
    )
}
