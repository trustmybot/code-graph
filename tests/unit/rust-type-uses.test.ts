// Uses of a type in Rust (docs/CODE_GRAPH.md, "A use of a type is a `uses_type` edge"): a type or a
// trait named in a parameter, a return type, a field, a variable, a generic argument, a bound, a cast
// or a type alias has an edge from the symbol that writes it, to the type its scope, a `use` or a
// path proves (the Rust Reference, "Names", "Paths"). The edges expected are written by hand from the
// language's rules, and are the same by name and by type.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { impact, lookupSymbol } from "../../src/index.ts";
import { describeTypeUses } from "../lib/type-uses.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const ROWS = "src/rows.rs";
const uses = (user: string, ...types: string[]): string[] => types.map((type) => `${user} -> ${ROWS}#${type}`);

/** Each way to use a type, where `p` is the path the file writes before its name. */
const written = (p: string): string => `
pub fn parameter(r: ${p}Row) -> u32 { r.id }
pub fn borrowed(r: &${p}Row) -> u32 { r.id }
pub fn returned() -> Option<${p}Row> { None }
pub fn local() -> u32 { let r: Option<${p}Row> = None; r.map_or(0, |r| r.id) }
pub fn closure() -> u32 { let f = |r: ${p}Row| r.id; f(${p}make()) }
pub fn literal() -> u32 { let r = ${p}Row { id: 1 }; r.id }
pub fn taken() -> u32 { let ${p}Row { id } = ${p}make(); id }
pub fn argument() -> usize { std::mem::size_of::<${p}Row>() }
pub fn collected() -> usize { Vec::<${p}Row>::new().len() }
pub fn cast(n: u32) -> u64 { n as ${p}Id }
pub fn bound<T: ${p}Store>(x: T) -> u32 { x.size() }
pub fn clause<T>(x: T) -> u32 where T: ${p}Store { x.size() }
pub fn dynamic(x: &dyn ${p}Store) -> u32 { x.size() }
pub fn opaque(x: impl ${p}Store) -> u32 { x.size() }
pub fn called(f: fn(${p}Row) -> ${p}Color) -> bool { f(${p}make()) == f(${p}make()) }
pub static KEPT: Option<${p}Row> = None;
pub const FIRST: Option<${p}Color> = None;
pub struct Property { pub row: ${p}Row }
pub struct Tuple(pub ${p}Row);
pub enum Variants { One(${p}Row), Two { color: ${p}Color } }
pub type Alias = Vec<${p}Row>;
pub trait Member { type Out: ${p}Store; fn save(&self, r: ${p}Row) -> ${p}Color; }
pub trait Extended: ${p}Store {}
pub struct Holder;
impl Holder { pub fn method(&self, r: ${p}Row) -> u32 { r.id } }
impl From<${p}Row> for Holder { fn from(r: ${p}Row) -> Self { let _ = r; Holder } }
impl ${p}Store for Holder { fn size(&self) -> u32 { 1 } }
`;

/** The users those ways make. */
const USERS = [
  ...["parameter", "borrowed", "returned", "local", "function", "literal", "taken", "argument", "collected"].flatMap((user) => uses(user, "Row")),
  ...["KEPT", "Property", "Tuple", "Alias", "Holder.method", "Holder.from"].flatMap((user) => uses(user, "Row")),
  ...["called", "Variants", "Member.save"].flatMap((user) => uses(user, "Color", "Row")),
  ...["bound", "clause", "dynamic", "opaque"].flatMap((user) => uses(user, "Store")),
  // The argument of the trait it implements, and that trait, by its heritage clause.
  ...uses("Holder", "Row", "Store"),
  ...uses("cast", "Id"),
  ...uses("FIRST", "Color"),
];

const FILES: Record<string, string> = {
  "Cargo.toml": '[package]\nname = "m"\nversion = "0.1.0"\nedition = "2021"\n',
  "Cargo.lock": 'version = 3\n\n[[package]]\nname = "m"\nversion = "0.1.0"\n',
  "src/lib.rs": "pub mod rows;\npub mod direct;\npub mod renamed;\npub mod paths;\npub mod none;\npub mod own;\n",
  [ROWS]: `pub struct Row { pub id: u32 }
#[derive(PartialEq)]
pub enum Color { Red, Blue }
pub type Id = u64;
pub trait Store { fn size(&self) -> u32; }
pub fn make() -> Row { Row { id: 1 } }
`,
  "src/direct.rs": `use crate::rows::{make, Color, Id, Row, Store};\n${written("")}`,
  "src/renamed.rs": `use crate::rows as r2;\n${written("r2::")}`,
  "src/paths.rs": written("crate::rows::"),
  "src/own.rs": `pub struct Node { pub next: Option<Box<Node>> }
pub trait Shape { type Out; fn out(&self) -> Self::Out; }
impl Node { pub fn new() -> Self { Self { next: None } } pub fn other(&self) -> Option<&Node> { None } }
impl Shape for Node { type Out = Node; fn out(&self) -> Self::Out { Node::new() } }
pub fn built() -> bool { let n = Node::new(); n.next.is_none() }
mod inner { pub struct Deep; pub fn deep(d: Deep) -> Deep { d } }
`,
  "src/none.rs": `use crate::rows::{Color, Row};
use std::fmt::Display;
pub fn generic<Row>(r: Row) -> Row { r }
pub struct Wrap<Color> { pub of: Color }
impl<Row> Wrap<Row> { pub fn get(self) -> Row { self.of } }
pub fn nearer() -> u32 { struct Row { own: u32 } let r: Row = Row { own: 1 }; r.own }
pub fn outside(s: String, d: &dyn Display, v: Vec<u8>) -> usize { let _ = d; s.len() + v.len() }
pub fn used(r: Row, c: Color) -> u32 { let _ = c; r.id }
#[cfg(unix)]
pub struct Many;
#[cfg(not(unix))]
pub struct Many;
pub fn which(m: Many) { let _ = m; }
`,
};

const RUST = {
  runs: spawnSync("rust-analyzer", ["--version"]).status === 0,
  required: (process.env["CODE_GRAPH_REQUIRE_RUST_ANALYZER"] ?? "") !== "",
  name: "rust-analyzer",
};

describeTypeUses("Rust", FILES, RUST, ({ from, edges, db, layer }) => {
  test("has an edge for each way to write it, through a `use`, a renamed module and a whole path", () => {
    for (const file of ["src/direct.rs", "src/renamed.rs", "src/paths.rs"]) {
      expect(from(file).filter((edge) => !edge.startsWith("Member ->") && !edge.startsWith("Extended ->"))).toEqual([...USERS].sort());
      // An associated type is a type of its trait; a supertrait's bound is the trait's.
      expect([...from(file), ...edges(file, "extends")].filter((edge) => edge.startsWith("Extended ->"))).toEqual(uses("Extended", "Store"));
    }
  });

  test("in the type's own file has one too, `Self` and an implementation's own type none", () => {
    expect(from(ROWS)).toEqual(uses("make", "Row"));
    const own = (user: string, type: string) => `${user} -> src/own.rs#${type}`;
    expect(from("src/own.rs").filter((edge) => !edge.startsWith("Node ->"))).toEqual([own("Out", "Node"), own("Node.other", "Node"), own("inner.deep", "inner.Deep")].sort());
  });

  test("an associated type has an `implements` edge to its trait, as a method has", () => {
    expect(edges("src/own.rs", "implements")).toEqual(["Node.out", "Out"].map((user) => `${user} -> src/own.rs#Shape`));
  });

  test("has none for a generic parameter, a nearer type and a name nothing proves", () => {
    expect(from("src/none.rs").filter((edge) => !edge.startsWith("nearer ->"))).toEqual(uses("used", "Color", "Row"));
    expect(from("src/none.rs").filter((edge) => edge.startsWith("nearer ->") && edge.includes(ROWS))).toEqual([]);
    expect(db().query("SELECT count(*) AS n FROM edges WHERE kind = 'uses_type' AND dst_id IS NULL").get()).toEqual({ n: 0 });
  });

  test("is read by a card and by impact, one step", () => {
    const card = lookupSymbol(db(), layer, "Id", ROWS).cards[0]!;
    expect(card.typeUsers?.map((user) => `${user.path} ${user.qualifiedName}`).sort()).toEqual(["src/direct.rs cast", "src/paths.rs cast", "src/renamed.rs cast"]);
    const answer = impact(db(), layer, "Id", { path: ROWS });
    if (answer.symbol === null) throw new Error("no Id");
    expect(answer.callers.map((c) => [c.qualifiedName, c.depth, c.typeUse])).toEqual(Array(3).fill(["cast", 1, "cast uses Id as a type"]));
  });
});
