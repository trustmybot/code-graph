//! The re-check on a graph with the columns it reads and writes: what each area, placement and
//! concept is marked, and which paths are test files. The parity with the TypeScript re-check on
//! graphs the TypeScript build wrote is tests/unit/native/knowledge-recheck.test.ts.
use code_graph_knowledge::{recheck_areas, recheck_concepts, test_files_of};
use rusqlite::{Connection, params};

const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

fn graph() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE files (layer TEXT, path TEXT);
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
    recheck_areas(&db, COMMIT, Some("tmb")).unwrap();
    recheck_areas(&db, COMMIT, None).unwrap();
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
    recheck_concepts(&db, COMMIT, &mut read).unwrap();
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
    let error = recheck_concepts(&db, COMMIT, &mut read).unwrap_err();
    assert_eq!(error.to_string(), "git could not list the tree of abc");
}
