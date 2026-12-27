//! The two sides of a diff prepared at once (`build_two_layers`), on a repo whose TypeScript
//! compiler is a shell script: the script tells the sides apart by their code, `fresh` being in the
//! second alone, and writes down each of its runs in the folder `runs`.
use super::{Side, Tools, build_sides, layer_for};
use crate::build_setup::TYPE_BASED;
use crate::commands::Fail;
use crate::repo::PROGRAM;
use code_graph_build::database::open_graph_db;
use code_graph_build::git_source::resolve_commit;
use code_graph_build::layer::{BuildOptions, build_layer};
use code_graph_tools::{CopyPlaces, ProcessEnv};
use rusqlite::Connection;
use rusqlite::types::Value;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

/// What the stand-in compiler does before `body`: `$side` is the side it answers for, `$runs` the
/// folder that holds a file for each run, named by its side and process.
const START: &str = r#"read -r request
case "$request" in *fresh*) side=second ;; *) side=first ;; esac
runs="$(dirname "$3")/runs"
echo "start $side" >> "$runs/log"
: > "$runs/$side.$$"
answer() { echo; echo "$1 {\"answers\":[{\"state\":\"external\"}]}"; }
wait_for() { n=0; until ls "$runs" | grep -q "^$1"; do n=$((n+1)); [ $n -gt 500 ] && exit 9; sleep 0.02; done; }
"#;

const ANSWER: &str = "echo \"end $side\" >> \"$runs/log\"\nanswer \"$4\"\n";

struct Shop {
    top: PathBuf,
    repo: String,
    places: CopyPlaces,
    script: String,
}

impl Drop for Shop {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.top);
    }
}

fn write(file: &Path, text: &str) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

impl Shop {
    /// A repo of two commits, and a compiler that runs `body`.
    fn new(name: &str, body: &str) -> Shop {
        let top = std::env::temp_dir().join(format!("cg-at-once-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&top);
        std::fs::create_dir_all(&top).unwrap();
        let top = top.canonicalize().unwrap();
        let at = |rel: &str| top.join(rel).to_string_lossy().into_owned();
        write(
            &top.join("state/tools/typescript/package.json"),
            r#"{"version":"5.9.3"}"#,
        );
        for file in ["typescript.js", "lib.es5.d.ts"] {
            write(&top.join("state/tools/typescript/lib").join(file), "");
        }
        write(&top.join("process.ts"), "");
        std::fs::create_dir_all(top.join("runs")).unwrap();
        let shop = Shop {
            repo: at("repo"),
            places: CopyPlaces {
                search_path: at("bin"),
                state_dir: at("state"),
                ..CopyPlaces::default()
            },
            script: at("process.ts"),
            top: top.clone(),
        };
        shop.compiler(body);
        std::fs::create_dir_all(&shop.repo).unwrap();
        shop.git(&["init", "-q"]);
        shop.commit(&[("shop.ts", "export function kept() {\n  return 1;\n}\n")]);
        shop.commit(&[(
            "shop.ts",
            "export function kept() {\n  return 1;\n}\nexport function fresh() {\n  return kept();\n}\n",
        )]);
        shop
    }

    /// Makes the compiler run `body` from now on.
    fn compiler(&self, body: &str) {
        let node = self.top.join("bin/node");
        write(&node, &format!("#!/bin/sh\n{START}{body}"));
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn git(&self, args: &[&str]) -> String {
        let run = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .current_dir(&self.repo)
            .output()
            .unwrap();
        assert!(run.status.success(), "git {args:?}: {run:?}");
        String::from_utf8_lossy(&run.stdout).trim().to_string()
    }

    fn commit(&self, files: &[(&str, &str)]) {
        for (rel, text) in files {
            write(&Path::new(&self.repo).join(rel), text);
        }
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "--no-gpg-sign", "-m", "edit"]);
    }

    fn graph(&self, name: &str) -> Connection {
        open_graph_db(&self.top.join(format!("{name}.db")), PROGRAM).unwrap()
    }

    /// Builds HEAD~1 and HEAD into `db`, as one diff does, at once when `room` says so.
    fn build(&self, db: &mut Connection, room: fn([u64; 2]) -> bool) -> Result<(), String> {
        let tools = Tools {
            repo: &self.repo,
            places: &self.places,
            typescript_script: Some(&self.script),
            room,
        };
        let side = |reference: &str| {
            let commit = resolve_commit(&ProcessEnv::now(), &self.repo, reference).unwrap();
            Side {
                reference: reference.to_string(),
                source: "commit",
                layer: layer_for(db, &commit, TYPE_BASED, &tools).ok().unwrap(),
                commit,
            }
        };
        let (mut base, mut candidate) = (side("HEAD~1"), side("HEAD"));
        build_sides(db, &tools, &mut base, &mut candidate, TYPE_BASED).map_err(|fail| match fail {
            Fail::Failure(message) | Fail::Usage(message) => message,
            Fail::Graph(error) => error.message,
        })
    }

    /// The rows two sides built in turn leave, in a graph of their own; the runs are forgotten.
    fn rows_in_turn(&self) -> Vec<String> {
        let mut db = self.graph("in-turn");
        self.build(&mut db, |_| false).unwrap();
        self.forget_runs();
        rows(&db)
    }

    fn forget_runs(&self) {
        std::fs::remove_dir_all(self.top.join("runs")).unwrap();
        std::fs::create_dir_all(self.top.join("runs")).unwrap();
    }

    /// The lines the compiler's runs wrote down.
    fn log(&self) -> Vec<String> {
        let text = std::fs::read_to_string(self.top.join("runs/log")).unwrap_or_default();
        text.lines().map(str::to_string).collect()
    }

    /// The compiler's processes that still run.
    fn left_running(&self) -> Vec<String> {
        let runs = std::fs::read_dir(self.top.join("runs")).unwrap();
        runs.filter_map(|run| {
            let name = run.unwrap().file_name().into_string().unwrap();
            let process = name.split_once('.')?.1.to_string();
            let there = Command::new("kill")
                .args(["-0", &process])
                .output()
                .unwrap();
            there.status.success().then_some(name)
        })
        .collect()
    }
}

/// Every row of every table in stored order, row ids included, but the times rows were written at
/// and the made-up ids of the areas, whose rows come with the file.
fn rows(db: &Connection) -> Vec<String> {
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let mut out = Vec::new();
    for table in tables {
        let mut statement = db.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
        let names: Vec<String> = statement.column_names().map(str::to_string).collect();
        let mut found = statement.query([]).unwrap();
        while let Some(row) = found.next().unwrap() {
            let values: Vec<Value> = names
                .iter()
                .enumerate()
                .filter(|(_, name)| !name.ends_with("_at") && (table != "areas" || *name != "id"))
                .map(|(at, _)| row.get(at).unwrap())
                .collect();
            out.push(format!("{table} {values:?}"));
        }
    }
    out
}

/// Rows with no regard to their order: the cache of parses is filled in the order files are first
/// parsed, whoever parses them.
fn sorted(mut rows: Vec<String>) -> Vec<String> {
    rows.sort();
    rows
}

fn layers(db: &Connection) -> i64 {
    // A layer half written would have files with no row in `layers`.
    db.query_row(
        "SELECT count(*) FROM (SELECT layer FROM layers UNION SELECT layer FROM files UNION SELECT layer FROM symbols)",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

#[test]
fn both_sides_tools_run_at_once_and_leave_the_rows_of_two_builds_in_turn() {
    let shop = Shop::new("rows", ANSWER);
    let in_turn = shop.rows_in_turn();
    assert!(in_turn.iter().any(|row| row.starts_with("edges ")));
    // Neither answers before the other has started; the second is ready first.
    shop.compiler(&format!(
        "[ $side = first ] && {{ wait_for second; sleep 0.2; }}\nwait_for first\n{ANSWER}"
    ));
    let mut db = shop.graph("at-once");
    shop.build(&mut db, |_| true).unwrap();
    assert_eq!(rows(&db), in_turn);
    let mut starts = shop.log()[..2].to_vec();
    starts.sort();
    assert_eq!(starts, ["start first", "start second"]);
}

#[test]
fn the_tools_take_turns_when_the_machine_has_no_room_for_both() {
    let shop = Shop::new("no-room", &format!("sleep 0.1\n{ANSWER}"));
    fn room(bytes: [u64; 2]) -> bool {
        assert_eq!(bytes, [39, 84], "the code each side's compiler reads");
        false
    }
    shop.build(&mut shop.graph("graph"), room).unwrap();
    assert_eq!(
        shop.log(),
        ["start first", "end first", "start second", "end second"]
    );
}

#[test]
fn a_side_already_built_leaves_one_build_that_asks_for_no_room() {
    let shop = Shop::new("one-side", ANSWER);
    let mut db = shop.graph("graph");
    shop.build(&mut db, |_| true).unwrap();
    shop.forget_runs();
    shop.commit(&[("shop.ts", "export function fresh() {}\n")]);
    shop.build(&mut db, |_| panic!("one side needs no room for two"))
        .unwrap();
    assert_eq!(shop.log(), ["start second", "end second"]);
}

#[test]
fn a_tool_that_fails_on_one_side_is_noted_as_in_turn_and_not_asked_again() {
    for side in ["first", "second"] {
        let body = format!("[ $side = {side} ] && {{ echo broken >&2; exit 3; }}\n{ANSWER}");
        let shop = Shop::new(&format!("tool-fails-{side}"), &body);
        let in_turn = shop.rows_in_turn();
        let mut db = shop.graph("at-once");
        shop.build(&mut db, |_| true).unwrap();
        assert_eq!(rows(&db), in_turn);
        let noted: i64 = db
            .query_row(
                "SELECT count(*) FROM layers WHERE strategy_note LIKE '%(broken)%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(noted, 1);
        let starts = shop.log().iter().filter(|l| l.starts_with("start")).count();
        assert_eq!(starts, 2);
    }
}

#[test]
fn a_side_whose_tool_the_system_killed_beside_the_other_s_is_built_again_by_itself() {
    let shop = Shop::new("killed", ANSWER);
    let in_turn = shop.rows_in_turn();
    shop.compiler(&format!(
        "[ $side = first ] && [ ! -e \"$runs/again\" ] && {{ : > \"$runs/again\"; kill -9 $$; }}\n{ANSWER}"
    ));
    let mut db = shop.graph("at-once");
    shop.build(&mut db, |_| true).unwrap();
    assert_eq!(rows(&db), in_turn);
    let log = shop.log();
    assert_eq!(log[log.len() - 2..], ["start first", "end first"]);
}

/// Makes HEAD's `dist/built.ts` unreadable past its size: no parser reads a built file, so its
/// commit fails only once its text is gathered for the compiler.
fn break_second_side(shop: &Shop) {
    let text: String = (0..4000)
        .map(|n| format!("export const v{n} = {n};\n"))
        .collect();
    std::fs::write(
        Path::new(&shop.repo).join("shop.ts"),
        "export function fresh() {}\n",
    )
    .unwrap();
    shop.commit(&[("dist/built.ts", &text)]);
    let blob = shop.git(&["rev-parse", "HEAD:dist/built.ts"]);
    let object = Path::new(&shop.repo)
        .join(".git/objects")
        .join(&blob[..2])
        .join(&blob[2..]);
    let bytes = std::fs::read(&object).unwrap();
    std::fs::set_permissions(&object, std::fs::Permissions::from_mode(0o644)).unwrap();
    std::fs::write(&object, &bytes[..bytes.len() / 2]).unwrap();
}

#[test]
fn a_side_that_fails_stops_the_other_s_tools_and_reports_as_in_turn() {
    let shop = Shop::new("side-fails", ANSWER);
    // Both commits hold `fresh` here, so the first side is told by the built file it lacks.
    shop.commit(&[("shop.ts", "export function kept() {}\n")]);
    break_second_side(&shop);
    let mut db = shop.graph("in-turn");
    let in_turn = shop.build(&mut db, |_| false).unwrap_err();
    assert_eq!(in_turn, "git could not read the files' contents");
    assert_eq!(layers(&db), 1, "the first side was built before");
    shop.forget_runs();
    shop.compiler("sleep 60 &\n: > \"$runs/sleep.$!\"\nwait\n");
    let mut db = shop.graph("at-once");
    let began = Instant::now();
    assert_eq!(shop.build(&mut db, |_| true).unwrap_err(), in_turn);
    assert!(began.elapsed() < Duration::from_secs(30), "it waited");
    assert_eq!(layers(&db), 0, "no layer, whole or half");
    let gone = Instant::now();
    while !shop.left_running().is_empty() {
        assert!(gone.elapsed() < Duration::from_secs(5), "a process is left");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn another_program_writes_the_graph_while_the_tools_run() {
    let shop = Shop::new("second-writer", ANSWER);
    let in_turn = {
        let mut db = shop.graph("in-turn");
        let commit = resolve_commit(&ProcessEnv::now(), &shop.repo, "HEAD").unwrap();
        build_layer(
            &mut db,
            &shop.repo,
            &commit,
            "base",
            &BuildOptions::default(),
        )
        .unwrap();
        shop.build(&mut db, |_| false).unwrap();
        shop.forget_runs();
        sorted(rows(&db))
    };
    shop.compiler(&format!("wait_for go\n{ANSWER}"));
    let mut db = shop.graph("at-once");
    std::thread::scope(|scope| {
        scope.spawn(|| {
            while shop.log().len() < 2 {
                std::thread::sleep(Duration::from_millis(10));
            }
            let mut other = shop.graph("at-once");
            // A write that had to wait for the diff would fail at once instead.
            other.pragma_update(None, "busy_timeout", 0).unwrap();
            let commit = resolve_commit(&ProcessEnv::now(), &shop.repo, "HEAD").unwrap();
            let options = BuildOptions::default();
            let written = build_layer(&mut other, &shop.repo, &commit, "base", &options);
            write(&shop.top.join("runs/go"), "");
            written.unwrap();
        });
        shop.build(&mut db, |_| true).unwrap();
    });
    assert_eq!(sorted(rows(&db)), in_turn);
}
