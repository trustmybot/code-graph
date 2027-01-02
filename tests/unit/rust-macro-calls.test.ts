// A call written in a macro's input (CODE_GRAPH.md, "Inside a macro, the tool says what is a call").
// The parser reads a macro's input as tokens (The Rust Reference, "Macros"), so a call there is found
// by its shape: a name, then a group in parentheses. With no answer from the language's tool, by name
// or when the tool cannot read the macro, the name is an unresolved call of the function the macro is
// written in, with a may edge, rule "macro-input", to what the file's scopes give for the name, or to
// what the same call written as code names in another file.
// Each expectation is read off the page.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { setEnv, restoreEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, deadCode, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

const HAS_RUST_ANALYZER = spawnSync("rust-analyzer", ["--version"]).status === 0;
if (!HAS_RUST_ANALYZER) console.warn("skipped: the tests of rust-macro-calls.test.ts that need rust-analyzer: none on PATH");

let project: string;
let cargoHome: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-macro-")));
  git(project, "init", "-q", "-b", "main");
  // An empty Cargo home of the test's own: the crate the repo depends on is not on disk.
  cargoHome = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-cargo-")));
  setEnv("CARGO_HOME", cargoHome);
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(cargoHome, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

// `faraway` is not on disk, so rust-analyzer cannot expand `faraway::shout!`: it gives no symbol
// for a name in its input.
const CARGO_TOML = lines("[package]", 'name = "press"', 'version = "0.1.0"', 'edition = "2021"', "", "[dependencies]", 'faraway = "1"');

const FILE = "src/lib.rs";
const PRESS = lines(
  "pub struct Ink(pub u32);", //                                              1
  "pub struct Plate {", //                                                    2
  "    pub size: u32,", //                                                    3
  "}", //                                                                     4
  "", //                                                                      5
  "// Its input is no expression: the macro makes no code of it.", //         6
  "macro_rules! bind {", //                                                   7
  "    ($($t:tt)*) => {", //                                                  8
  "        0", //                                                             9
  "    };", //                                                                10
  "}", //                                                                     11
  "", //                                                                      12
  "pub fn squeeze(n: u32) -> u32 {", //                                       13
  "    n", //                                                                 14
  "}", //                                                                     15
  "pub fn roll(n: u32) -> u32 {", //                                          16
  "    n", //                                                                 17
  "}", //                                                                     18
  "pub fn dry() -> u32 {", //                                                 19
  "    0", //                                                                 20
  "}", //                                                                     21
  "pub fn fold(n: u32) -> u32 {", //                                          22
  "    n", //                                                                 23
  "}", //                                                                     24
  "pub fn count() -> u32 {", //                                               25
  "    0", //                                                                 26
  "}", //                                                                     27
  "pub fn trim(n: u32) -> u32 {", //                                          28
  "    n", //                                                                 29
  "}", //                                                                     30
  "pub fn wet(n: u32) -> u32 {", //                                           31
  "    n", //                                                                 32
  "}", //                                                                     33
  "pub fn cut(n: u32) -> u32 {", //                                           34
  "    n", //                                                                 35
  "}", //                                                                     36
  "pub fn idle() -> u32 {", //                                                37
  "    0", //                                                                 38
  "}", //                                                                     39
  "", //                                                                      40
  "pub fn print(xs: Vec<u32>) -> u32 {", //                                   41
  "    assert_eq!(squeeze(1), xs.iter().count() as u32);", //                 42
  '    println!("{} {:?}", dry(), vec![fold(2), fold(3)]);', //               43
  "    let a: u32 = faraway::shout!(roll(2), Ink(3), xs.count(), far::trim(4));", // 44
  "    let b = bind!(fn trim(x) wet!(5) Plate { size: 6 });", //              45
  "    let c = bind!(if (a) return (7) |cut| cut(8));", //                    46
  "    let d = stringify!(wet(9));", //                                       47
  "    a + b + c + d.len() as u32", //                                        48
  "}", //                                                                     49
  "", //                                                                      50
  "#[test]", //                                                               51
  "fn rolls() {", //                                                          52
  "    roll(1);", //                                                          53
  "    squeeze(1);", //                                                       54
  "}", //                                                                     55
);

const PRINT = `${FILE}:print`;
const MACRO_INPUT_RULE = "macro-input";

type CallRow = { src: string; dst_name: string; line: number; dst: string | null; call_state: string; strategy: string };

function calls(db: Database, layer: string): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state, e.strategy
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
    )
    .all(layer) as CallRow[];
}

/** The calls `print` makes on a line, as `name state`, with ` -> target` on one that has an edge. */
const onLine = (rows: CallRow[], line: number): string[] =>
  rows.filter((r) => r.src === PRINT && r.line === line).map((r) => `${r.dst_name} ${r.call_state}${r.dst === null ? "" : ` -> ${r.dst.slice(FILE.length + 1)}`}`);

/** The may edges of `print`, as `line target rule candidates`, in the order written. */
const mayEdges = (db: Database, layer: string): string[] =>
  (
    db
      .query(
        `SELECT m.line, d.qualified_name AS dst, m.rule, m.candidates FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
          WHERE m.layer = ? AND s.qualified_name = 'print' ORDER BY m.line, m.pos`,
      )
      .all(layer) as { line: number; dst: string; rule: string; candidates: number }[]
  ).map((m) => `${m.line} ${m.dst} ${m.rule} ${m.candidates}`);

async function built(strategy: "type-based" | "name-based"): Promise<Database> {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "Cargo.toml": CARGO_TOML, [FILE]: PRESS });
  const db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "b", { force: true, strategy });
  return db;
}

/** The functions `dead` lists as unused or test-only. */
function listedDead(db: Database): { unused: string[]; testOnly: string[] } {
  const rows = deadCode(db, "b", { kind: "function", limit: 200 }).rows;
  const of = (category: string) => rows.filter((r) => r.category === category).map((r) => r.qualifiedName).toSorted();
  return { unused: of("unused"), testOnly: of("test-only") };
}

const may = (line: number, target: string) => `${line} ${target} ${MACRO_INPUT_RULE} 1`;

// `count` is only a method's name there and `trim` the end of a path or a name `fn` declares; `wet!`
// names a macro; `cut` is a closure's parameter; `idle` is called nowhere; `print` is the entry.
const NEVER_CALLED = ["count", "cut", "idle", "print", "trim"];

describe("name-based resolution for Rust: a call in a macro's input", () => {
  test("each is an unresolved call, once, with a may edge to the function or tuple struct the file's scopes give", async () => {
    const db = await built("name-based");
    try {
      const rows = calls(db, "b");
      expect(onLine(rows, 42)).toEqual(["squeeze unresolved", "iter unresolved", "count unresolved"]);
      // A macro in a macro's input: `vec!` inside `println!`.
      expect(onLine(rows, 43)).toEqual(["dry unresolved", "fold unresolved", "fold unresolved"]);
      expect(onLine(rows, 44)).toEqual(["roll unresolved", "Ink unresolved", "count unresolved", "trim unresolved"]);
      expect(mayEdges(db, "b")).toEqual([
        may(42, "squeeze"),
        may(43, "dry"),
        may(43, "fold"),
        may(43, "fold"),
        may(44, "roll"),
        may(44, "Ink"),
        // By name nothing says `stringify!` makes no call of its input.
        may(47, "wet"),
      ]);
    } finally {
      db.close();
    }
  });

  test("a method's name, a longer path, a name `fn` declares, a nested macro's name, a keyword, a struct expression and a name bound there make no edge", async () => {
    const db = await built("name-based");
    try {
      const rows = calls(db, "b");
      // `wet!(5)` and `Plate { … }` are no calls; `fn trim(x)` has the shape of one.
      expect(onLine(rows, 45)).toEqual(["trim unresolved"]);
      // `if` and `return` are keywords; `cut` is a closure's parameter there.
      expect(onLine(rows, 46)).toEqual(["cut unresolved"]);
      const targets = mayEdges(db, "b").map((m) => m.split(" ")[1]);
      for (const name of ["count", "trim", "cut", "Plate"]) expect(targets).not.toContain(name);
      expect(rows.filter((r) => r.src === PRINT && r.dst !== null)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a function called only in a macro's input in production code is neither unused nor test-only", async () => {
    const db = await built("name-based");
    try {
      // `dry`, `fold` and `wet` have a may edge from `print` alone; `roll` and `squeeze` a test's call too.
      expect(listedDead(db)).toEqual({ unused: NEVER_CALLED, testOnly: [] });
    } finally {
      db.close();
    }
  });
});

// `unproven_as_code` makes the calls of `unproven` outside a macro.
const SHEET: Record<string, string> = {
  ".gitignore": RECORD_IGNORE,
  "Cargo.toml": lines("[package]", 'name = "sheet"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/lib.rs": lines(
    "pub mod ink;",
    "pub mod page;",
    "#[path = \"odd.rs\"]",
    "pub mod placed;",
    "pub fn at_root(n: u32) -> u32 { n }",
  ),
  "src/ink.rs": lines(
    "pub fn dip(n: u32) -> u32 { n }",
    "pub fn blot(n: u32) -> u32 { n }",
    "pub fn drip(n: u32) -> u32 { n }",
    "pub fn smear(n: u32) -> u32 { n }",
    "pub fn dry(n: u32) -> u32 { n }",
    "pub struct Drop(pub u32);",
    "impl Drop { pub fn new() -> Self { Drop(1) } }",
    "#[cfg(unix)]",
    "pub fn twice() -> u32 { 1 }",
    "#[cfg(not(unix))]",
    "pub fn twice() -> u32 { 2 }",
    "pub mod well { pub fn deep() -> u32 { 1 } }",
  ),
  "src/odd.rs": lines("pub fn spot() -> u32 { 1 }"),
  "src/page.rs": lines(
    "use crate::ink::{self, blot as stain, dip, smear, Drop};",
    "macro_rules! bind { ($($t:tt)*) => { 0 }; }",
    "pub fn imported() { assert_eq!(dip(2), 3); }",
    "pub fn renamed() { assert_eq!(stain(2), 3); }",
    'pub fn by_path() { println!("{} {} {}", crate::ink::drip(2), ink::well::deep(), super::at_root(1)); }',
    'pub fn by_self() { println!("{}", self::here()); }',
    "pub fn here() -> u32 { 1 }",
    "pub fn made() { assert!(Drop(1).0 == 1); }",
    "const RATE: u32 = 3;",
    'pub fn reads_both_ways() -> u32 { let rate = RATE; println!("{}", RATE); rate }',
    // Unresolved, from here on: as code too, or as the input has the name for itself.
    "pub fn unproven_as_code() -> u32 { ink::twice() + crate::placed::spot() + gone(1) + gone::dip(1) + Drop::new().0 }",
    'pub fn unproven() { println!("{}", ink::twice() + crate::placed::spot() + gone(1) + gone::dip(1) + Drop::new().0); }',
    "pub fn hidden(smear: fn(u32) -> u32) { assert_eq!(smear(1), 1); }",
    "pub fn bound() -> u32 { bind!(|smear| smear(1)) + bind!(let smear = 1; smear(1)) + bind!(use a::smear; smear(1)) + bind!(mod ink {} ink::dry(1)) }",
  ),
};

describe("name-based resolution for Rust: a call in a macro's input of a function another file declares", () => {
  let db: Database;
  const from = (fn: string): string[] =>
    (
      db
        .query(
          `SELECT d.path || ':' || d.qualified_name || ' ' || m.kind || ' ' || m.rule || ' ' || m.candidates AS edge
             FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
            WHERE m.layer = 'b' AND s.path = 'src/page.rs' AND s.qualified_name = ? ORDER BY m.pos`,
        )
        .all(fn) as { edge: string }[]
    ).map((r) => r.edge);
  const edge = (target: string) => `src/${target} calls ${MACRO_INPUT_RULE} 1`;

  beforeEach(async () => {
    const sha = commitFiles(project, SHEET);
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "name-based" });
  });
  afterEach(() => db.close());

  test("one a `use` brings in, renamed or not, and one by a module's path have a may edge to it, and no must edge", () => {
    expect(from("imported")).toEqual([edge("ink.rs:dip")]);
    expect(from("renamed")).toEqual([edge("ink.rs:blot")]);
    expect(from("by_path")).toEqual([edge("ink.rs:drip"), edge("ink.rs:well.deep"), edge("lib.rs:at_root")]);
    expect(from("by_self")).toEqual([edge("page.rs:here")]);
    expect(from("made")).toEqual([edge("ink.rs:Drop")]);
    const made = calls(db, "b").filter((r) => ["imported", "renamed", "by_path", "by_self", "made"].some((f) => r.src === `src/page.rs:${f}`));
    expect(made.length).toBe(7);
    expect(made.filter((r) => r.dst !== null || r.call_state !== "unresolved")).toEqual([]);
    // `twice` is declared two times; `smear` and `dry` are called only under names the code binds.
    const unused = listedDead(db).unused;
    for (const used of ["dip", "blot", "drip", "well.deep", "at_root"]) expect(unused).not.toContain(used);
    for (const name of ["smear", "dry"]) expect(unused).toContain(name);
  });

  test("a constant read as code and in a macro's input has the edge of the read as code alone", () => {
    const must = db
      .query(
        `SELECT e.kind || ' ' || d.qualified_name AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND s.qualified_name = 'reads_both_ways'`,
      )
      .all();
    expect(must).toEqual([{ edge: "references RATE" }]);
    expect(from("reads_both_ways")).toEqual([]);
  });

  test("one that is unresolved as code, and one whose name the code around or the input binds, has no edge", () => {
    const asCode = calls(db, "b").filter((r) => r.src === "src/page.rs:unproven_as_code");
    expect(asCode.map((r) => `${r.dst_name} ${r.call_state}`)).toEqual(["twice unresolved", "spot unresolved", "gone unresolved", "dip unresolved", "new unresolved"]);
    for (const fn of ["unproven", "hidden", "bound"]) expect([fn, ...from(fn)]).toEqual([fn]);
  });
});

describe.skipIf(!HAS_RUST_ANALYZER)("type-based resolution for Rust: a call in a macro's input the tool gives no answer for", () => {
  test("a call the tool resolves is stored once, with no may edge", async () => {
    const db = await built("type-based");
    try {
      const rows = calls(db, "b");
      expect(rows.filter((r) => r.src === PRINT && r.line === 42 && r.dst_name === "squeeze")).toEqual([
        { src: PRINT, dst_name: "squeeze", line: 42, dst: `${FILE}:squeeze`, call_state: "resolved", strategy: "type-based" },
      ]);
      expect(onLine(rows, 43)).toEqual(["dry resolved -> dry", "fold resolved -> fold", "fold resolved -> fold"]);
      expect(mayEdges(db, "b").filter((m) => m.startsWith("42 ") || m.startsWith("43 "))).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("in a macro of a crate not on disk, each is an unresolved call with a may edge to what the file's scopes give", async () => {
    const db = await built("type-based");
    try {
      const rows = calls(db, "b");
      expect(onLine(rows, 44)).toEqual(["roll unresolved", "Ink unresolved", "count unresolved", "trim unresolved"]);
      expect(mayEdges(db, "b")).toEqual([may(44, "roll"), may(44, "Ink")]);
    } finally {
      db.close();
    }
  });

  test("in a macro the tool names, a name it gives no symbol for is an unresolved call with no may edge", async () => {
    const db = await built("type-based");
    try {
      const rows = calls(db, "b");
      expect(onLine(rows, 45)).toEqual(["trim unresolved"]);
      expect(onLine(rows, 46)).toEqual(["cut unresolved"]);
      // `stringify!` makes no code of its input: rust-analyzer would name `wet` if it were called.
      expect(onLine(rows, 47)).toEqual(["wet unresolved"]);
    } finally {
      db.close();
    }
  });

  test("a function called only in the input of a macro the tool cannot read is neither unused nor test-only", async () => {
    const db = await built("type-based");
    try {
      // `roll` has a test's call and a may edge from `print`; `wet` is called nowhere, as rust-analyzer reads it.
      expect(listedDead(db)).toEqual({ unused: [...NEVER_CALLED, "wet"].toSorted(), testOnly: [] });
    } finally {
      db.close();
    }
  });
});
