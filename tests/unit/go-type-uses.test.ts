// Uses of a type in Go (docs/CODE_GRAPH.md, "A use of a type is a `uses_type` edge"): a type named in
// a parameter, a result, a field, a variable, a type argument, a constraint, an assertion or another
// type's body has an edge from the symbol that writes it, to the type the package or the import proves
// ("Declarations and scope", "Packages"). The edges expected are written by hand from the language's
// rules, and are the same by name and by type.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { areaEdges, impact, lookupSymbol, testsFor, upsertArea } from "../../src/index.ts";
import { describeTypeUses } from "../lib/type-uses.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const ROWS = "rows/rows.go";
const uses = (user: string, ...types: string[]): string[] => types.map((type) => `${user} -> ${ROWS}#${type}`);

/** Each way to use a type, where `p` is what the file writes before its name. */
const written = (p: string): string => `
func Parameter(r ${p}Row) int { return r.ID }
func Pointer(r *${p}Row) int { return r.ID }
func Variadic(rs ...${p}Row) int { return len(rs) }
func Long(a, b int, r ${p}Row) int { return a + b + r.ID }
func Returned() (r ${p}Row, err error) { return }
func Local() int { var r ${p}Row; return r.ID }
func Slices() any { return make([]${p}Row, 1) }
func Keys(m map[${p}Color]chan ${p}Row) int { return len(m) }
func Takes(f func(${p}Row) ${p}Color) bool { return f == nil }
func Made() any { return new(${p}Row) }
func Literal() any { return &${p}Row{ID: 1} }
func Literals() any { return []${p}Row{{ID: 1}} }
func Asserted(x any) bool { _, ok := x.(${p}Row); return ok }
func Switched(x any) int {
	switch x.(type) {
	case ${p}Color, *${p}Row:
		return 1
	}
	return 0
}
func Pointed(x *${p}Row) any { return (*${p}Row)(x) }
func Argument(p ${p}Pair[${p}Row, int]) int { return p.Second }
func Explicit() any { return Zero[${p}Row]() }
func Bound[T ${p}Store](x T) int { return x.Size() }
func Closure() any { return func(r ${p}Row) int { return r.ID } }
var Variable []${p}Row
type Property struct{ row *${p}Row }
type Embedded struct{ ${p}Row }
type Member interface { Save(r ${p}Row) ${p}Color }
type Extended interface { ${p}Store; More() int }
type Bounded[T ${p}Store] struct{ of T }
type Defined ${p}Row
type Alias = ${p}Row
type Holder struct{}
func (h *Holder) Method(r ${p}Row) *Holder { return h }
func Zero[T any]() (t T) { return }
`;

/** The users those ways make, in the file `file`. */
const users = (file: string): string[] =>
  [
    ...["Parameter", "Pointer", "Variadic", "Long", "Returned", "Local", "Slices", "Made", "Literal", "Literals", "Asserted", "Pointed", "Explicit", "function"].flatMap((user) => uses(user, "Row")),
    ...["Variable", "Property", "Embedded", "Defined", "Alias", "Holder.Method"].flatMap((user) => uses(user, "Row")),
    ...["Keys", "Takes", "Switched", "Member.Save"].flatMap((user) => uses(user, "Color", "Row")),
    ...uses("Argument", "Pair", "Row"),
    ...["Bound", "Extended", "Bounded"].flatMap((user) => uses(user, "Store")),
    `Holder.Method -> ${file}#Holder`,
  ].sort();

const FILES: Record<string, string> = {
  "go.mod": "module ex.com/m\n\ngo 1.22\n",
  [ROWS]: `package rows

type Row struct{ ID int }
type Color int
type Store interface{ Size() int }
type Pair[A, B any] struct {
	First  A
	Second B
}
type Rows []Row

func Own(r Row) int { return r.ID }
func (r Row) Same() int { return r.ID }
func Convert(n int) int { return int(Color(n)) }
`,
  "rows/beside.go": `package rows\n${written("")}`,
  "use/direct.go": `package use\n\nimport "ex.com/m/rows"\n${written("rows.")}`,
  "alias/renamed.go": `package alias\n\nimport r2 "ex.com/m/rows"\n${written("r2.")}`,
  "none/none.go": `package none

import (
	"strings"

	"ex.com/m/rows"
)

type Row struct{ Near int }
type box[T any] struct{ of T }

func Generic[Row any](r Row) Row { return r }
func (b box[Row]) Get() (r Row) { return b.of }
func Hides(rows box[int]) int { return rows.of }
func Shadowed() int {
	type Row struct{ Own int }
	var r Row
	return r.Own
}
func Nearer(r Row) int { return r.Near }
func Outside(b strings.Builder, e error, s string) int { return b.Len() }
func Called() int { return rows.Own(rows.Row{}) }
`,
  "near/near.go": `package near

type Row struct{ Top int }

func Two(n int) any {
	var before Row
	type Row struct{ In int; next *Row }
	if n > 1 {
		type Row []string
		return Row{}
	}
	_ = before
	return Row{In: n}
}
func Other(r Row) any {
	type Row struct{ of *[]Color }
	return func() any { return new(Row) }
}
func After() any {
	{
		type Row int
		_ = Row(1)
	}
	return Row{}
}

type Color int

var Held = func() any {
	type Shade struct{ Color }
	return Shade{}
}
`,
  // Two files that no build holds together declare the name.
  "many/a_linux.go": "package many\n\ntype Many struct{}\n",
  "many/a_other.go": "//go:build !linux\n\npackage many\n\ntype Many struct{}\n",
  "many/use.go": "package many\n\nfunc Which(m *Many) {}\nfunc Lost(g *Gone) {}\n",
  "tests/rows_test.go": 'package tests\n\nimport "ex.com/m/rows"\n\nfunc fake() rows.Row { return rows.Row{} }\n',
};

const GO = { runs: spawnSync("go", ["version"]).status === 0, required: (process.env["CODE_GRAPH_REQUIRE_GO"] ?? "") !== "", name: "go" };

describeTypeUses("Go", FILES, GO, ({ from, edges, db, layer, commit }) => {
  test("has an edge for each way to write it, in the package and through an import", () => {
    expect(from("rows/beside.go")).toEqual(users("rows/beside.go"));
    expect(from("use/direct.go")).toEqual(users("use/direct.go"));
    expect(from("alias/renamed.go")).toEqual(users("alias/renamed.go"));
  });

  test("in the type's own file has one too, a receiver and a conversion none", () => {
    expect(from(ROWS)).toEqual([...uses("Own", "Row"), ...uses("Rows", "Row")]);
    // The conversion is a call, which the type checker alone resolves.
    expect(edges(ROWS, "calls")).toEqual(layer === "type-based" ? uses("Convert", "Color") : []);
  });

  test("has none for a type parameter, a nearer type and a name nothing proves", () => {
    expect(from("none/none.go")).toEqual([`Called -> ${ROWS}#Row`, "Hides -> none/none.go#box", "Nearer -> none/none.go#Row", "Shadowed -> none/none.go#Row"]);
    // The type checker reads the one the build keeps.
    const kept = process.platform === "linux" ? "linux" : "other";
    expect(from("many/use.go")).toEqual(layer === "type-based" ? [`Which -> many/a_${kept}.go#Many`] : []);
    expect(db().query("SELECT count(*) AS n FROM edges WHERE kind = 'uses_type' AND dst_id IS NULL").get()).toEqual({ n: 0 });
  });

  test("goes to the type a function declares where that is in scope, by its line", () => {
    const uses = db()
      .query(
        `SELECT s.qualified_name || '@' || s.start_line || ' -> ' || d.qualified_name || '@' || d.start_line AS edge FROM edges e JOIN symbols s ON s.id = e.src_id
           JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'uses_type' AND s.path = 'near/near.go'`,
      )
      .all(layer) as { edge: string }[];
    // A name the function binds elsewhere may be the package's, which the type checker alone says.
    const checked = layer === "type-based" ? ["After@19 -> Row@3", "Two@5 -> Row@3"] : [];
    expect(uses.map((use) => use.edge).sort()).toEqual(
      ["Held@29 -> Shade@30", "Other@15 -> Row@3", "Row@16 -> Color@27", "Row@7 -> Row@7", "Shade@30 -> Color@27", "Two@5 -> Row@7", "Two@5 -> Row@9", "function at line 17@17 -> Row@16", ...checked].sort(),
    );
    const held = db()
      .query("SELECT t.start_line AS line, p.qualified_name AS holder FROM symbols t JOIN symbols p ON p.id = t.parent_id WHERE t.layer = ? AND t.path = 'near/near.go' AND t.kind = 'type' AND p.kind <> 'file' ORDER BY 1")
      .all(layer);
    expect(held).toEqual([[7, "Two"], [9, "Two"], [16, "Other"], [21, "After"], [30, "Held"]].map(([line, holder]) => ({ line, holder })));
    expect(db().query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND path = 'near/near.go' AND kind = 'field' AND qualified_name <> 'Row.Top'").get(layer)).toEqual({ n: 0 });
  });

  test("is read by a card and impact, and by no test and no edge between areas", () => {
    const card = lookupSymbol(db(), layer, "Store", ROWS).cards[0]!;
    expect(card.callers).toEqual([]);
    expect(card.typeUsers?.map((user) => `${user.path} ${user.qualifiedName}`).sort()).toEqual(["alias/renamed.go", "rows/beside.go", "use/direct.go"].flatMap((file) => ["Bound", "Bounded", "Extended"].map((user) => `${file} ${user}`)));
    const answer = impact(db(), layer, "Pair", { path: ROWS });
    if (answer.symbol === null) throw new Error("no Pair");
    expect(answer.callers.map((c) => [c.qualifiedName, c.depth, c.typeUse])).toEqual(Array(3).fill(["Argument", 1, "Argument uses Pair as a type"]));
    expect(testsFor(db(), layer, ["use/direct.go#Bound"]).tests).toEqual([]);
    for (const area of ["rows", "use"]) upsertArea(db(), { kind: "human" }, { name: area, purpose: `The ${area}.`, include: [`${area}/**`], exclude: [] }, commit());
    const between = areaEdges(db(), layer, { from: "use", to: "rows" });
    if (between.view !== "pairs") throw new Error(`expected pairs, got ${between.view}`);
    expect(between.pairs.flatMap((pair) => pair.samples.map((sample) => sample.kind))).not.toContain("uses_type");
  });
});
