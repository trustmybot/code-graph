//! The re-check on a graph with the columns it reads and writes: what each area, placement and
//! concept is marked, and which paths are test files. The parity with the TypeScript re-check on
//! graphs the TypeScript build wrote is tests/unit/native/knowledge-recheck.test.ts.
use code_graph_knowledge::{
    BASE_LAYER, checked_layer, host_mark, recheck_areas, recheck_concepts, rechecks_after,
    test_files_of,
};
use rusqlite::{Connection, params};

const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

fn graph() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE layers (layer TEXT PRIMARY KEY, built_at TEXT);
         CREATE TABLE files (layer TEXT, path TEXT);
         CREATE TABLE symbols (id INTEGER PRIMARY KEY, layer TEXT, path TEXT, qualified_name TEXT, parent_id INTEGER);
         CREATE TABLE areas (id TEXT PRIMARY KEY, name TEXT UNIQUE, purpose TEXT, parent_id TEXT, include TEXT, exclude TEXT,
           builtin INTEGER, status TEXT, status_reason TEXT, file_count INTEGER, written_count INTEGER, checked_sha TEXT,
           created_by TEXT, updated_by TEXT, created_at TEXT, updated_at TEXT);
         CREATE TABLE area_placements (area_id TEXT, ordinal INTEGER, path TEXT, qualified_name TEXT, present INTEGER);
         CREATE TABLE concepts (id TEXT PRIMARY KEY, name TEXT, design_page TEXT, status TEXT, status_reason TEXT, checked_at TEXT, checked_sha TEXT);
         CREATE TABLE concept_anchors (concept_id TEXT, ordinal INTEGER, path TEXT, qualified_name TEXT, present INTEGER);",
    )
    .unwrap();
    for path in [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/d.ts",
        "src/x.test.ts",
        "qa/smoke.ts",
    ] {
        db.execute("INSERT INTO files VALUES ('base', ?)", [path])
            .unwrap();
    }
    db.execute(
        "INSERT INTO symbols VALUES (1, 'base', 'src/a.ts', 'run', NULL)",
        [],
    )
    .unwrap();
    db
}

fn area(db: &Connection, id: &str, include: &str, exclude: &str, written: i64) {
    db.execute(
        "INSERT INTO areas (id, name, purpose, include, exclude, builtin, status, file_count, written_count) VALUES (?, ?, '', ?, ?, 0, 'ok', 0, ?)",
        params![id, id, include, exclude, written],
    )
    .unwrap();
}

fn status(db: &Connection, id: &str) -> (String, Option<String>, i64) {
    db.query_row(
        "SELECT status, status_reason, file_count FROM areas WHERE id = ?",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

#[test]
fn areas_are_marked_ok_broken_or_for_review_and_tests_is_written_once() {
    let db = graph();
    area(&db, "steady", r#"["src/*.ts"]"#, r#"["src/x.test.ts"]"#, 4);
    area(&db, "empty", r#"["lib/**"]"#, "[]", 2);
    area(&db, "grown", r#"["src"]"#, "[]", 2);
    area(&db, "placing", "[]", "[]", 0);
    db.execute(
        "INSERT INTO area_placements VALUES ('placing', 0, 'src/a.ts', 'run', 1), ('placing', 1, 'src/b.ts', 'gone', 1)",
        [],
    )
    .unwrap();
    recheck_areas(&db, BASE_LAYER, COMMIT, Some("tmb")).unwrap();
    recheck_areas(&db, BASE_LAYER, COMMIT, None).unwrap();
    assert_eq!(status(&db, "steady"), ("ok".into(), None, 4));
    assert_eq!(
        status(&db, "empty"),
        (
            "broken".into(),
            Some("matches no file at 0123456789ab".into()),
            0
        )
    );
    assert_eq!(
        status(&db, "grown"),
        (
            "review".into(),
            Some(
                "holds 5 files at 0123456789ab, 2 when it was written; look at its patterns".into()
            ),
            5
        )
    );
    assert_eq!(
        status(&db, "placing"),
        (
            "broken".into(),
            Some("places symbols gone: src/b.ts#gone at 0123456789ab".into()),
            0
        )
    );
    let present: Vec<i64> = db
        .prepare("SELECT present FROM area_placements ORDER BY ordinal")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(present, vec![1, 0]);
    let tests: Vec<(String, i64, String, String)> = db
        .prepare(
            "SELECT status, file_count, created_by, checked_sha FROM areas WHERE name = 'tests'",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        tests,
        vec![("ok".into(), 1, "\"tmb\"".into(), COMMIT.into())]
    );
}

#[test]
fn test_files_are_the_test_rule_and_the_tests_area_patterns() {
    let db = graph();
    let paths: Vec<String> = [
        "qa/smoke.ts",
        "tests/old/a.ts",
        "src/x.test.ts",
        "src/a.ts",
        "src/x.test.ts",
    ]
    .map(String::from)
    .to_vec();
    assert_eq!(
        test_files_of(&db, &paths).unwrap(),
        vec!["tests/old/a.ts", "src/x.test.ts"]
    );
    db.execute(
        "INSERT INTO areas (id, name, purpose, include, exclude, builtin, status, file_count, written_count) VALUES ('t', 'tests', '', '[\"qa\"]', '[\"tests/old\"]', 1, 'ok', 0, 0)",
        [],
    )
    .unwrap();
    assert_eq!(
        test_files_of(&db, &paths).unwrap(),
        vec!["qa/smoke.ts", "src/x.test.ts"]
    );
    assert!(test_files_of(&db, &[]).unwrap().is_empty());
}

#[test]
fn concepts_name_their_anchors_and_design_page_gone() {
    let db = graph();
    db.execute_batch(
        "INSERT INTO concepts (id, name, design_page, status) VALUES ('kept', 'kept', 'README.md#Été', 'broken'),
           ('moved', 'moved', 'README.md#gone', 'verified'), ('lost', 'lost', 'docs/x.md', 'verified'), ('plain', 'plain', NULL, 'verified');
         INSERT INTO concept_anchors VALUES ('kept', 0, 'src/a.ts', 'run', 0), ('kept', 1, 'src/b.ts', '', 0),
           ('plain', 0, 'src/a.ts', 'walk', 1), ('plain', 1, 'src/z.ts', '', 1);",
    )
    .unwrap();
    let mut asked = Vec::new();
    let mut read = |path: &str| {
        asked.push(path.to_string());
        Ok((path == "README.md").then(|| "# Fixture\n## Été\n".to_string()))
    };
    recheck_concepts(&db, BASE_LAYER, COMMIT, &mut read).unwrap();
    let marks: Vec<(String, String, Option<String>, String)> = db
        .prepare("SELECT id, status, status_reason, checked_sha FROM concepts ORDER BY id")
        .unwrap()
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let at = "0123456789ab";
    assert_eq!(
        marks,
        vec![
            ("kept".into(), "verified".into(), None, COMMIT.into()),
            (
                "lost".into(),
                "broken".into(),
                Some(format!("design page gone at {at}: no file docs/x.md")),
                COMMIT.into()
            ),
            (
                "moved".into(),
                "broken".into(),
                Some(format!(
                    "design page gone at {at}: no heading #gone in README.md"
                )),
                COMMIT.into()
            ),
            (
                "plain".into(),
                "broken".into(),
                Some(format!("gone at {at}: src/a.ts#walk, src/z.ts")),
                COMMIT.into()
            ),
        ]
    );
    assert!(asked.contains(&"docs/x.md".to_string()));
}

#[test]
fn a_file_the_reader_cannot_read_stops_the_recheck_with_its_words() {
    let db = graph();
    db.execute("INSERT INTO concepts (id, name, design_page, status) VALUES ('c', 'c', 'README.md', 'verified')", [])
        .unwrap();
    let mut read = |_: &str| Err("git could not list the tree of abc".to_string());
    let error = recheck_concepts(&db, BASE_LAYER, COMMIT, &mut read).unwrap_err();
    assert_eq!(error.to_string(), "git could not list the tree of abc");
}

#[test]
fn declared_rows_are_checked_against_a_hosts_base_else_the_layer_built_last() {
    let db = graph();
    let build = |layer: &str, built_at: &str| {
        db.execute("INSERT INTO layers VALUES (?, ?)", [layer, built_at])
            .unwrap();
    };
    assert_eq!(checked_layer(&db).unwrap(), BASE_LAYER);
    build("task:x", "2026-01-09");
    assert_eq!(checked_layer(&db).unwrap(), BASE_LAYER);
    build("checkout:main", "2026-01-03");
    build("checkout:old", "2026-01-02");
    assert_eq!(checked_layer(&db).unwrap(), "checkout:main");
    // Built in the same millisecond, the later one written.
    build("checkout:fix", "2026-01-03");
    assert_eq!(checked_layer(&db).unwrap(), "checkout:fix");
    assert!(rechecks_after(&db, "checkout:main").unwrap());
    assert!(!rechecks_after(&db, "task:x").unwrap());
    // An unmarked graph's base is an older command's: it counts only when built last.
    build(BASE_LAYER, "2026-01-01");
    assert_eq!(checked_layer(&db).unwrap(), "checkout:fix");
    assert!(rechecks_after(&db, "checkout:main").unwrap());
    assert!(rechecks_after(&db, BASE_LAYER).unwrap());
    db.execute(
        "UPDATE layers SET built_at = '2026-01-10' WHERE layer = 'base'",
        [],
    )
    .unwrap();
    assert_eq!(checked_layer(&db).unwrap(), BASE_LAYER);
    assert!(rechecks_after(&db, "checkout:main").unwrap());
    db.execute(
        "UPDATE layers SET built_at = '2026-01-01' WHERE layer = 'base'",
        [],
    )
    .unwrap();
    // Marked, with the re-check due and with it done: the host's base, whenever it was built.
    for due in [true, false] {
        host_mark::mark(&db).unwrap();
        assert_eq!(host_mark::recheck_is_due(&db).unwrap(), due);
        assert_eq!(checked_layer(&db).unwrap(), BASE_LAYER);
        assert!(!rechecks_after(&db, "checkout:main").unwrap());
        assert!(rechecks_after(&db, BASE_LAYER).unwrap());
        host_mark::recheck_done(&db).unwrap();
    }
    db.execute("DELETE FROM layers WHERE layer = 'base'", [])
        .unwrap();
    assert_eq!(checked_layer(&db).unwrap(), "checkout:fix");
    assert!(rechecks_after(&db, "checkout:main").unwrap());
}

#[test]
fn a_graph_is_marked_once_and_a_recheck_is_due_only_when_it_holds_base() {
    let db = graph();
    assert!(!host_mark::is_marked(&db).unwrap());
    // Nothing to record in a graph with no mark.
    host_mark::recheck_done(&db).unwrap();
    assert!(!host_mark::is_marked(&db).unwrap());
    host_mark::mark(&db).unwrap();
    assert!(host_mark::is_marked(&db).unwrap());
    assert!(!host_mark::recheck_is_due(&db).unwrap());
    // A base built after the mark is re-checked by its own build.
    db.execute("INSERT INTO layers VALUES ('base', '2026-01-01')", [])
        .unwrap();
    host_mark::mark(&db).unwrap();
    assert!(!host_mark::recheck_is_due(&db).unwrap());
}

#[test]
fn a_recheck_reads_the_layer_it_is_given() {
    let db = graph();
    area(&db, "steady", r#"["src/*.ts"]"#, "[]", 1);
    db.execute("INSERT INTO files VALUES ('checkout:main', 'src/a.ts')", [])
        .unwrap();
    recheck_areas(&db, "checkout:main", COMMIT, None).unwrap();
    assert_eq!(status(&db, "steady"), ("ok".into(), None, 1));
    assert_eq!(
        tests_area_files(&db),
        0,
        "the tests area holds the checkout's test files, none"
    );
    recheck_areas(&db, BASE_LAYER, COMMIT, None).unwrap();
    assert_eq!(tests_area_files(&db), 1);
}

/// How many files the built-in tests area holds.
fn tests_area_files(db: &Connection) -> i64 {
    db.query_row(
        "SELECT file_count FROM areas WHERE name = 'tests'",
        [],
        |row| row.get(0),
    )
    .unwrap()
}
