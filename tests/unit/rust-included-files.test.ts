// A Rust file an `include!` takes in (src/languages/rust/README.md, "A name another file declares"):
// its code stands in the module that takes it in, which may give a name in the builds where the item
// of the file is left out. So an item under `cfg` there proves nothing by name, but where the `cfg`
// around the use proves it. The project compiles, and off Windows each name under `cfg` in `part.rs`
// and `body.rs` is the one of `host.rs` (conditional-compilation.html, names/scopes.html).
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const FILES: Record<string, string> = {
  "Cargo.toml": lines("[package]", 'name = "till"', 'version = "0.1.0"', 'edition = "2021"'),
  "src/lib.rs": lines("pub mod host;", "pub mod lender;", "pub mod wrapped;"),
  "src/lender.rs": lines("pub fn lent() -> i32 { 1 }", "pub fn other() -> i32 { 2 }"),
  "src/host.rs": lines(
    'include!("part.rs");',
    "#[cfg(not(windows))]",
    "mod off { pub fn pick() -> i32 { 1 } pub const RATE: i32 = 1; pub struct Coin(pub i32); pub mod inner { pub fn deep() -> i32 { 1 } } }",
    "#[cfg(not(windows))]",
    "pub use off::{inner, pick, Coin, RATE};",
    "#[cfg(not(windows))]",
    "use crate::lender::other as lent;",
    "pub fn body() -> i32 {",
    "    #[cfg(not(windows))]",
    "    fn local() -> i32 { 1 }",
    '    include!("body.rs")',
    "}",
  ),
  "src/part.rs": lines(
    "#[cfg(windows)]",
    "pub fn pick() -> i32 { 2 }",
    "#[cfg(windows)]",
    "pub const RATE: i32 = 2;",
    "#[cfg(windows)]",
    "pub struct Coin(pub i32);",
    "#[cfg(windows)]",
    "pub mod inner { pub fn deep() -> i32 { 2 } }",
    "#[cfg(windows)]",
    "use crate::lender::lent;",
    "pub fn sure() -> i32 { 3 }",
    "impl Coin { pub fn new() -> Self { Self(1) } }",
    "pub fn by_name() -> i32 { pick() + RATE + lent() + Coin(1).0 }",
    "pub fn by_path() -> i32 { self::pick() + self::RATE + self::lent() + self::inner::deep() }",
    "pub mod below { pub fn up() -> i32 { super::pick() + super::sure() } }",
    "pub fn always() -> i32 { sure() + self::sure() }",
    "#[cfg(windows)]",
    "pub fn under_its_cfg() -> i32 { pick() + RATE }",
  ),
  "src/body.rs": lines("{", "    #[cfg(windows)]", "    fn local() -> i32 { 2 }", "    local()", "}"),
  // The `include!` is in a macro's input.
  "src/wrapped.rs": lines("macro_rules! same { ($($t:tt)*) => { $($t)* } }", 'same! { include!("in_macro.rs"); #[cfg(not(windows))] fn held() -> i32 { 1 } }'),
  "src/in_macro.rs": lines("#[cfg(windows)]", "fn held() -> i32 { 2 }", "pub fn holds() -> i32 { held() }"),
};

const NAME = "name-based";
let project: string;
let db: Database;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-included-")));
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES });
  db = openGraphDb(project, null);
  await buildLayer(db, project, sha, NAME, { force: true, strategy: NAME });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

test("an item under `cfg` in an included file is no target of a call or a read, but under its own `cfg`", () => {
  const made = db
    .query(
      `SELECT s.qualified_name AS user, e.kind AS kind, d.path AS at, d.qualified_name AS target
         FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind IN ('calls', 'references') ORDER BY e.kind, s.path, e.pos`,
    )
    .all(NAME) as { user: string; kind: string; at: string; target: string }[];
  expect(made.map((e) => `${e.user} ${e.kind} ${e.at.replace("src/", "")} ${e.target}`)).toEqual([
    "below.up calls part.rs sure",
    "always calls part.rs sure",
    "always calls part.rs sure",
    "under_its_cfg calls part.rs pick",
    "under_its_cfg references part.rs RATE",
  ]);
});
