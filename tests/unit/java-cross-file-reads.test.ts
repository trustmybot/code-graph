// Java's reads of a constant and its method references on a type of another file (CODE_GRAPH.md, "Edges
// on proof"): `Rates.TAX`, a statically imported `TAX` and `Rates::help`. The type is the one its
// canonical name proves (JLS 6.4.1, 6.5.5), and the member one that type itself declares. Each reader
// below is a package of its own that names what `app.a` and `app.other` declare, and the edges expected
// are written by hand from the language's rules, by name. With javac the reads of a constant are the
// same and those only it can prove, `typed`; it answers the method reference itself.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { jdkDescribe } from "../lib/jdk.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, layerRow, lookupSymbol, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const DECLARED: Record<string, string> = {
  "app/a/Rates.java": `package app.a;
public class Rates extends RatesBase {
  public static final int TAX = 3;
  public static final String NAME = "rates";
  public static int count;
  public final int size = 1;
  public static int help(int x) { return x; }
  public static class Inner { public static final int DEEP = 4; public static int dig(int x) { return x; } }
}
`,
  "app/a/RatesBase.java": "package app.a;\npublic class RatesBase { public static final int INHERITED = 5; public static int above(int x) { return x; } }\n",
  "app/a/Tools.java": `package app.a;
public class Tools {
  public static final int WIDTH = 7;
  public static int help(int x) { return x; }
  public static int twice(int x) { return x; }
  public static int twice(long x) { return 0; }
  public String toString() { return ""; }
}
`,
  "app/a/Unit.java": "package app.a;\npublic interface Unit { int SIZE = 1; }\n",
  "app/a/Color.java": "package app.a;\npublic enum Color { RED, GREEN; public static final Color FIRST = RED; }\n",
  "app/a/Hidden.java": "package app.a;\nclass Hidden { static final int H = 1; }\n",
  "app/a/Box.java": "package app.a;\npublic class Box { public static Side Lid = new Side(); public static class Lid { public static final int EDGE = 1; } }\n",
  "app/a/Side.java": "package app.a;\npublic class Side { public final int EDGE = 2; }\n",
  "app/a/Hides.java": "package app.a;\npublic class Hides { private static final int TAX = 1; static final int WIDTH = 1; }\n",
  "app/a/Vars.java": "package app.a;\npublic class Vars { public static Side Tools = new Side(); public static final int V = 1; }\n",
  // Types of the same names, which a package or an on-demand import may give instead.
  "app/other/Rates.java": "package app.other;\npublic class Rates { public static final int TAX = 9; }\n",
  "app/other/Names.java": "package app.other;\npublic class Names { public static final String NAME = \"n\"; public static int TAX() { return 1; } }\n",
  "app/other/Holds.java": "package app.other;\npublic class Holds { public static final int TAX = 1; public static class Rates { public static final int TAX = 2; } }\n",
  "app/other/Plain.java": "package app.other;\npublic class Plain { public static final int UNRELATED = 1; }\n",
  "app/other/PlainChild.java": "package app.other;\npublic class PlainChild extends Plain {}\n",
  "app/other/Runs.java": "package app.other;\npublic class Runs implements Runnable { public void run() {} }\n",
  // One canonical name in two source roots.
  "one/app/twin/Twin.java": "package app.twin;\npublic class Twin { public static final int T = 1; }\n",
  "two/app/twin/Twin.java": "package app.twin;\npublic class Twin { public static final int T = 2; }\n",
  "app/other/Twin.java": "package app.other;\npublic class Twin { public static final int T = 3; }\n",
  // Types of the names the readers' own packages declare in two source roots (`roots`).
  "app/other/Two.java": `package app.other;
public class Two { public static final int K = 1; public static int help(int x) { return x; } public static class In { public static final int DEEP = 1; } }
`,
  "app/other/Up.java": "package app.other;\npublic class Up { public static class In {} }\n",
};

const TWO = "class Two { static final int K = 2; static int help(int x) { return x; } static class In { static final int DEEP = 2; } }";
const UP = "class Up { static final int TAX = 1; static class In { static final int TAX = 1; } }";
// One byte over what the graph parses of a file.
const NOT_PARSED = `${TWO}\n//${"x".repeat(1_000_000)}`;

const FN = "java.util.function.IntUnaryOperator";
const TAX = "reads_field app/a/Rates.java Rates.TAX";

/** The source roots besides the repo's top that may hold a file of a reader's package. */
const ROOTS = ["one", "two"] as const;

/** A reader: its imports, its file's text after them, any file beside it, any file of its package in other source roots, the edges its file has to others, and its reads by type when javac proves more. */
type Reader = { imports?: string; text: string; beside?: Record<string, string>; roots?: Partial<Record<(typeof ROOTS)[number], Record<string, string>>>; edges: string[]; typed?: string[] };

const LINKED: Record<string, Reader> = {
  "a type a single-type import names": { imports: "import app.a.Rates;", text: "class Use { int f() { return Rates.TAX; } }", edges: [`Use.f ${TAX}`] },
  "a constant a static import names": { imports: "import static app.a.Rates.TAX;", text: "class Use { int f() { return TAX + 1; } }", edges: [`Use.f ${TAX}`] },
  "one edge for a constant read both ways on several lines": { imports: "import app.a.Rates;\nimport static app.a.Rates.TAX;", text: "class Use { int f() { return TAX\n + Rates.TAX\n + TAX; } }", edges: [`Use.f ${TAX}`] },
  "a type an on-demand import gives": { imports: "import app.a.*;", text: "class Use { int f() { return Rates.TAX; } }", edges: [`Use.f ${TAX}`] },
  "a type of the file's package, before an on-demand import": {
    imports: "import app.a.*;",
    text: "class Use { int f() { return Rates.TAX; } }",
    beside: { "Rates.java": "class Rates { static final int TAX = 1; }" },
    edges: ["Use.f reads_field $/Rates.java Rates.TAX"],
  },
  "a type of the package that a file of another name declares": {
    imports: "import app.a.*;",
    text: "class Use { int f() { return Rates.TAX; } }",
    beside: { "Many.java": "class Many {}\nclass Rates { static final int TAX = 1; }" },
    edges: ["Use.f reads_field $/Many.java Rates.TAX"],
  },
  "a nested type by its outer type, by its import and by a static import": {
    imports: "import app.a.Tools;\nimport app.a.Color;\nimport app.other.Holds;\nimport app.a.Rates.Inner;\nimport static app.a.Rates.Inner.DEEP;",
    text: `class Use { int f() { return Holds.Rates.TAX; } int g() { return Inner.DEEP; } int h() { return DEEP; } ${FN} i() { return Inner::dig; } }`,
    edges: [
      "Use.f reads_field app/other/Holds.java Holds.Rates.TAX",
      "Use.g reads_field app/a/Rates.java Rates.Inner.DEEP",
      "Use.h reads_field app/a/Rates.java Rates.Inner.DEEP",
      "Use.i references app/a/Rates.java Rates.Inner.dig",
    ],
  },
  "a type written with its package": { text: `class Use { int f() { return app.a.Tools.WIDTH; } ${FN} g() { return app.a.Tools::help; } }`, edges: ["Use.f reads_field app/a/Tools.java Tools.WIDTH", "Use.g references app/a/Tools.java Tools.help"] },
  "an interface's and an enum's constants": {
    imports: "import app.a.*;",
    text: "class Use { int f() { return Unit.SIZE; } boolean g(Object o) { return o == Color.RED || o == Color.FIRST; } }",
    edges: ["Use.f reads_field app/a/Unit.java Unit.SIZE", "Use.g reads_field app/a/Color.java Color.FIRST", "Use.g reads_field app/a/Color.java Color.RED"],
  },
  "a constant read through, in a lambda, in a field's value and in an annotation": {
    imports: "import app.a.*;\nimport static app.a.Rates.NAME;",
    text: '@SuppressWarnings(NAME)\nclass Use { int f() { return Rates.NAME.length(); }\n java.util.function.IntSupplier g() { return () -> Rates.TAX; }\n int h = Tools.WIDTH; }',
    edges: ["Use reads_field app/a/Rates.java Rates.NAME", "Use reads_field app/a/Tools.java Tools.WIDTH", "Use.f reads_field app/a/Rates.java Rates.NAME", `function at line 6 ${TAX}`],
  },
  "of a type three source roots declare, the one beside the reader": {
    imports: "import app.other.*;",
    text: "class Use { int f() { return Two.K; } }",
    beside: { "Two.java": TWO },
    roots: { one: { "Two.java": TWO }, two: { "Two.java": NOT_PARSED } },
    edges: ["Use.f reads_field $/Two.java Two.K"],
  },
  "a method the type alone has by the name": { imports: "import app.a.Tools;", text: `class Use { ${FN} f() { return Tools::help; } }`, edges: ["Use.f references app/a/Tools.java Tools.help"] },
  "a name a variable of another method has": { imports: "import static app.a.Rates.TAX;", text: "class Use { int f(int TAX) { return TAX; } int g() { return TAX; } }", edges: [`Use.g ${TAX}`] },
  "a name the supertypes in the repo do not have": {
    imports: "import app.a.Rates;\nimport app.other.*;\nimport static app.a.Rates.TAX;",
    text: "class Use extends PlainChild { int f() { return TAX; } int g() { return Rates.TAX; } class In { int h() { return TAX; } } }",
    edges: [`Use.In.h ${TAX}`, `Use.f ${TAX}`, `Use.g ${TAX}`],
  },
  "a constant an on-demand static import gives, declared or inherited, and a type beside one": {
    imports: "import static app.a.Rates.*;\nimport app.a.Rates;\nimport app.a.Tools;",
    text: "class Use { int f() { return TAX; } int g() { return INHERITED; } int h() { return Tools.WIDTH + Rates.Inner.DEEP; } }",
    edges: [`Use.f ${TAX}`, "Use.g reads_field app/a/RatesBase.java RatesBase.INHERITED", "Use.h reads_field app/a/Rates.java Rates.Inner.DEEP", "Use.h reads_field app/a/Tools.java Tools.WIDTH"],
  },
  "an inherited constant, through its type, a static import and the class around": {
    imports: "import app.a.Rates;\nimport static app.a.Rates.INHERITED;",
    text: "class Use { int f() { return Rates.INHERITED; } int g() { return INHERITED; } }\nclass Low extends Rates { int h() { return INHERITED + TAX; } }",
    edges: ["Low.h reads_field app/a/RatesBase.java RatesBase.INHERITED", `Low.h ${TAX}`, ...["f", "g"].map((m) => `Use.${m} reads_field app/a/RatesBase.java RatesBase.INHERITED`)],
  },
  "an inherited constant before a statically imported one": {
    imports: "import app.other.Holds;\nimport static app.a.Rates.TAX;",
    text: "class Use extends Holds { int f() { return TAX; } class In { int g() { return TAX; } } }",
    edges: ["Use.In.g reads_field app/other/Holds.java Holds.TAX", "Use.f reads_field app/other/Holds.java Holds.TAX"],
  },
  "a member type inherited, before an imported type": {
    imports: "import app.a.Rates;\nimport app.other.Holds;",
    text: "class Use extends Holds { int f() { return 0 + Rates.TAX; } }",
    edges: ["Use.f reads_field app/other/Holds.java Holds.Rates.TAX"],
  },
  "a name a supertype has and does not pass on": { imports: "import app.a.Hides;\nimport static app.a.Rates.TAX;\nimport static app.a.Tools.WIDTH;", text: "class Use extends Hides { int f() { return TAX; } int g() { return WIDTH; } }", edges: [`Use.f ${TAX}`, "Use.g reads_field app/a/Tools.java Tools.WIDTH"] },
  "in an anonymous class, and below the types whose members the language gives": {
    imports: "import app.a.*;\nimport static app.a.Rates.TAX;",
    text: "class Use implements Cloneable, java.io.Serializable { Object f() { return new Object() { int g() { return TAX; } }; } Object h() { return new Side() { int i() { return Rates.TAX; } }; } }",
    edges: [`g ${TAX}`, `i ${TAX}`],
  },
  "a static field that is no constant, and not one read through a value": {
    imports: "import app.a.*;",
    text: "class Use { int f() { return Rates.count + new Rates().size; } }",
    edges: ["Use.f reads_field app/a/Rates.java Rates.count"],
    typed: ["Use.f reads_field app/a/Rates.java Rates.count", "Use.f reads_field app/a/Rates.java Rates.size"],
  },
  "a field of the type, not its member type of that name": {
    imports: "import app.a.Box;",
    text: "class Use { int f() { return Box.Lid.EDGE; } }",
    edges: ["Use.f reads_field app/a/Box.java Box.Lid"],
    typed: ["Use.f reads_field app/a/Box.java Box.Lid", "Use.f reads_field app/a/Side.java Side.EDGE"],
  },
};

const NOT_LINKED: Record<string, Omit<Reader, "edges">> = {
  "a parameter, a local, a pattern variable and a lambda's parameter hide a statically imported name": {
    imports: "import static app.a.Rates.TAX;",
    text: `class Use { int a(int TAX) { return TAX; } int b() { int TAX = 1; return TAX; } boolean c(Object o) { return o instanceof Integer TAX && TAX > 0; } ${FN} d() { return TAX -> TAX; } }`,
  },
  "a field of the class or of a class around it hides a statically imported name": { imports: "import static app.a.Rates.TAX;", text: "class Use { int TAX; int f() { return TAX; } class In { int g() { return TAX; } } }" },
  "a supertype outside the repo may have a field or a member type of the name": { imports: "import app.a.Rates;\nimport static app.a.Rates.TAX;", text: "class Use implements Runnable { public void run() { int a = TAX; int b = Rates.TAX; } }", typed: [`Use.run ${TAX}`] },
  "a supertype of the repo may inherit one from outside it": { imports: "import app.other.Runs;\nimport static app.a.Rates.TAX;", text: "class Use extends Runs { int f() { return TAX; } }", typed: [`Use.f ${TAX}`] },
  "an anonymous class may inherit one": { imports: "import static app.a.Rates.TAX;", text: "class Use { Object f() { return new Thread() { int g() { return TAX; } }; } }", typed: [`g ${TAX}`] },
  "an anonymous class declares a field of the name": { imports: "import static app.a.Rates.TAX;", text: "class Use { Object f() { return new Object() { int TAX = 2; int g() { return TAX; } }; } }" },
  "a supertype that is not found may have one": { imports: "import app.a.Rates;\nimport static app.a.Rates.TAX;", text: "class Use extends lib.Missing { int f() { return TAX; } int g() { return Rates.TAX; } }" },
  "an on-demand static import gives a variable of the type's name": { imports: "import app.a.Tools;\nimport static app.a.Vars.*;", text: "class Use { int f() { return Tools.EDGE; } }", typed: ["Use.f reads_field app/a/Side.java Side.EDGE"] },
  "an on-demand static import from outside the repo may give one": { imports: "import app.a.Rates;\nimport static java.lang.Math.*;", text: "class Use { int f() { return Rates.TAX; } }", typed: [`Use.f ${TAX}`] },
  "an on-demand static import of what is not found may give one": { imports: "import app.a.Rates;\nimport static lib.Missing.*;", text: "class Use { int f() { return Rates.TAX; } }" },
  "a variable or a field of the type's name hides the type": {
    imports: `import app.a.Rates;\nimport app.a.Side;`,
    text: `class Use { int f(Side Rates) { return Rates.EDGE; } ${FN} g(${FN} Tools) { return Tools::applyAsInt; } }`,
    typed: ["Use.f reads_field app/a/Side.java Side.EDGE"],
  },
  "a member type and a local class hide a type": {
    imports: "import app.a.*;",
    text: "class Use { static class Rates { static int TAX; } int f() { return Rates.TAX; } int g() { class Tools { static int WIDTH; } return Tools.WIDTH; } }",
  },
  "an inherited method": { imports: "import app.a.Rates;", text: `class Use { ${FN} g() { return Rates::above; } }` },
  "an overloaded method, one Object has too, and one of a type that has a supertype": {
    imports: "import app.a.*;",
    text: `class Use { ${FN} f() { return Tools::twice; } java.util.function.Function<Tools, String> g() { return Tools::toString; } ${FN} h() { return Rates::help; } java.util.function.Supplier<Tools> i() { return Tools::new; } }`,
  },
  "a type two on-demand imports give": { imports: "import app.a.*;\nimport app.other.*;", text: "class Use { int f() { return Rates.TAX; } }" },
  "a type two source roots declare": { imports: "import app.twin.Twin;\nimport static app.twin.Twin.T;", text: "class Use { int f() { return Twin.T; } int g() { return T; } }" },
  "a type of the package that two source roots declare, before an on-demand import": {
    imports: "import app.other.*;",
    text: `class Use { int f() { return Two.K; } int g() { return Two.In.DEEP; } ${FN} h() { return Two::help; } }`,
    roots: { one: { "Two.java": TWO }, two: { "Two.java": TWO } },
  },
  "a type two on-demand imports give, one of them from two source roots": { imports: "import app.twin.*;\nimport app.other.*;", text: "class Use { int f() { return Twin.T; } }" },
  "a supertype two source roots declare may have a field of the name": {
    imports: "import app.other.*;\nimport static app.a.Rates.TAX;",
    text: "class Use extends Up { int f() { return TAX; } }\nclass Nested extends Up.In { int g() { return TAX; } }",
    roots: { one: { "Up.java": UP }, two: { "Up.java": UP } },
  },
  "a type of the package in a file too large to parse, before an on-demand import": {
    imports: "import app.other.*;",
    text: "class Use { int f() { return Two.K; } }",
    roots: { one: { "Two.java": NOT_PARSED } },
  },
  "a type two source roots declare, one in a file too large to parse": {
    text: "class Use { int f() { return Two.K; } }",
    roots: { one: { "Two.java": TWO }, two: { "Two.java": NOT_PARSED } },
  },
  "a type that is not public in another package": { imports: "import app.a.*;", text: "class Use { int f() { return Hidden.H; } }" },
  "a type of java.lang or of a library that shares its name with one elsewhere": {
    imports: "import java.util.logging.*;\nimport lib.Rates;",
    text: "class Use { int f() { return Integer.MAX_VALUE; } int g() { return Rates.TAX; } }",
  },
  "a name two static imports take from two types": { imports: "import static app.a.Rates.NAME;\nimport static app.other.Names.NAME;", text: "class Use { String f() { return NAME; } }" },
  "a write and a case label": {
    imports: "import app.a.*;\nimport static app.a.Rates.TAX;",
    text: "class Use { void f(int n, Color c) { Rates.count = 1; Rates.count++; switch (n) { case TAX: break; } switch (c) { case RED: break; } } }",
    typed: ["Use.f reads_field app/a/Color.java Color.RED", `Use.f ${TAX}`],
  },
  "a type of the unnamed package, which no other package sees": { text: "class Use { int f() { return Loose.L; } }" },
};

const READERS = [...Object.entries(LINKED), ...Object.entries(NOT_LINKED).map(([name, r]): [string, Reader] => [name, { ...r, edges: [] }])];
const folderOf = (at: number): string => `use/r${at}`;

const FILES: Record<string, string> = { ".gitignore": RECORD_IGNORE, "Loose.java": "class Loose { static final int L = 1; }\n", ...DECLARED };
READERS.forEach(([, r], at) => {
  const folder = folderOf(at);
  const head = `package ${folder.replace("/", ".")};\n`;
  FILES[`${folder}/Use.java`] = `${head}${r.imports ?? ""}\n${r.text}\n`;
  for (const [name, text] of Object.entries(r.beside ?? {})) FILES[`${folder}/${name}`] = `${head}${text}\n`;
  for (const root of ROOTS) for (const [name, text] of Object.entries(r.roots?.[root] ?? {})) FILES[`${root}/${folder}/${name}`] = `${head}${text}\n`;
});

let project: string;
let commit: string;
let db: Database;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-java-cross-file-")));
  commit = gitRepo(project, FILES);
  db = openGraphDb(project, null);
  await buildLayer(db, project, commit, "names", { force: true, strategy: "name-based" });
});

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The read and reference edges from a reader's file to other files, its own folder written `$`. */
function edgesOf(layer: string, at: number, kinds = ["reads_field", "references"]): string[] {
  const file = `${folderOf(at)}/Use.java`;
  const rows = db
    .query(
      `SELECT s.qualified_name AS src, e.kind, d.path, d.qualified_name AS dst FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND s.path = ? AND d.path <> s.path AND e.kind IN (${kinds.map((k) => `'${k}'`).join()})`,
    )
    .all(layer, file) as { src: string; kind: string; path: string; dst: string }[];
  return rows.map((r) => `${r.src} ${r.kind} ${r.path.replace(folderOf(at), "$")} ${r.dst}`).sort();
}

describe("by name, a name of another file links", () => {
  Object.entries(LINKED).forEach(([name, r], at) => test(name, () => expect(edgesOf("names", at)).toEqual([...r.edges].sort())));
});

describe("by name, no edge is made, since", () => {
  Object.keys(NOT_LINKED).forEach((name, i) => test(name, () => expect(edgesOf("names", Object.keys(LINKED).length + i)).toEqual([])));
});

test("a constant's card lists its readers of other files", () => {
  const [card] = lookupSymbol(db, "names", "Rates.TAX", "app/a/Rates.java").cards;
  const readers = card?.fieldReaders.map((r) => r.path) ?? [];
  expect(readers).toContain(`${folderOf(0)}/Use.java`);
  expect(readers).toContain(`${folderOf(1)}/Use.java`);
});

test("a method reference with no proof stays an unresolved reference", () => {
  const at = Object.keys(LINKED).length + Object.keys(NOT_LINKED).findIndex((name) => name.startsWith("an overloaded method"));
  const rows = db.query("SELECT e.dst_name AS name FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'names' AND s.path = ? AND e.kind = 'references' AND e.dst_id IS NULL ORDER BY e.pos").all(`${folderOf(at)}/Use.java`);
  expect(rows).toEqual([{ name: "twice" }, { name: "toString" }, { name: "help" }]);
});

jdkDescribe("with javac", () => {
  test("the reads of a constant are those by name and what javac alone proves, and it answers the method references", async () => {
    await buildLayer(db, project, commit, "types", { force: true, strategy: "type-based" });
    expect(layerRow(db, "types")?.strategy).toBe("type-based");
    READERS.forEach(([name, r], at) => expect([name, edgesOf("types", at, ["reads_field"])]).toEqual([name, r.typed ?? edgesOf("names", at, ["reads_field"])]));
    const reader = (start: string): number => Object.keys(LINKED).findIndex((name) => name.startsWith(start));
    expect(edgesOf("types", reader("a method the type alone"))).toEqual(["Use.f references app/a/Tools.java Tools.help"]);
    // `Rates.Inner` before `.DEEP` names a type and runs nothing.
    expect(edgesOf("types", reader("a constant an on-demand static import gives"), ["calls"])).toEqual([]);
  });
});
