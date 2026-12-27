// Java's calls of a static method, and its creations and heritage clauses, that name a type of another
// file (CODE_GRAPH.md, "Edges on proof"): `Tools.help(1)`, a statically imported `help(1)`,
// `new Tools()`, `extends Tools`. The type is the one its canonical name proves (JLS 6.4.1, 6.5.5), and
// the method the one of its name that type has (15.12). Each reader below is a package of its own that
// names what other packages declare, and the edges expected are written by hand from the language's
// rules, by name; javac, where there is a JDK, gives every one of them too.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { jdkDescribe } from "../lib/jdk.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, layerRow, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(120_000);

const DECLARED: Record<string, string> = {
  "app/a/Tools.java": `package app.a;
public class Tools {
  public Tools() {}
  public static int help(int x) { return x; }
  public static int twice(int x) { return x; }
  public static int twice(long x) { return 0; }
  public static String toString(int x) { return ""; }
  public int size() { return 1; }
  public static class Inner { public static int dig(int x) { return x; } }
}
`,
  "app/a/Base.java": "package app.a;\npublic class Base { public static int above(int x) { return x; } }\n",
  "app/a/Child.java": "package app.a;\npublic class Child extends Base { public static int own(int x) { return x; } }\n",
  "app/a/Unit.java": "package app.a;\npublic interface Unit { static int one() { return 1; } default int size() { return 1; } }\n",
  "app/a/Color.java": "package app.a;\npublic enum Color { RED; public static Color first() { return RED; } }\n",
  "app/other/Tools.java": "package app.other;\npublic class Tools { public static int help(int x) { return 0; } }\n",
  "app/other/Helps.java": "package app.other;\npublic class Helps { public int help(int x) { return x; } }\n",
  "app/other/Holds.java": "package app.other;\npublic class Holds { public static class Tools {} }\n",
  "app/other/Plain.java": "package app.other;\npublic class Plain { public int help; }\n",
  "app/other/Runs.java": "package app.other;\npublic class Runs implements Runnable { public void run() {} }\n",
  "app/other/Lost.java": "package app.other;\npublic class Lost { public static int help(int x) { return 0; } }\n",
  "app/other/Up.java": "package app.other;\npublic class Up { public static class app { public static class a { public static class Tools { public static int help(int x) { return 0; } } } } }\n",
  // A type named like the package its own package is in.
  "app/lower/app.java": "package app.lower;\npublic class app { public static class a { public static class Tools { public static int help(int x) { return 0; } } } }\n",
  "app/other/Far.java": "package app.other;\npublic class Far { public static class Part {} }\n",
  // The file's folder is not its package's: `app.moved.Foo` is in moved/, and app/moved/ holds another.
  "app/moved/Foo.java": "package app.elsewhere;\npublic class Foo { public static final int K = 1; }\n",
  "moved/Foo.java": "package app.moved;\npublic class Foo { public static final int K = 2; public static int help(int x) { return x; } }\n",
  // Packages named like a type of java.lang and one of a library.
  "Character/Sub.java": "package Character;\npublic class Sub { public static final int K = 1; public static int help(int x) { return x; } }\n",
  "Shape/Sub.java": "package Shape;\npublic class Sub { public static final int K = 1; public static int help(int x) { return x; } }\n",
  // A type a syntax error leaves in the wrong place, and one that may hold more than was read.
  "app/broken/Many.java": "package app.broken;\npublic class Many { public static int help(int x) { return x; }\n",
};

const HELP = "calls app/a/Tools.java Tools.help";

/** A reader: its imports, its file's text after them, any file beside it, and the edges its file has to others. */
type Reader = { imports?: string; text: string; beside?: Record<string, string>; edges: string[] };

const LINKED: Record<string, Reader> = {
  "a method of a type a single-type import names": { imports: "import app.a.Tools;", text: "class Use { int f() { return Tools.help(1); } }", edges: [`Use.f ${HELP}`] },
  "a method of a type an on-demand import gives": { imports: "import app.a.*;", text: "class Use { int f() { return Tools.help(1); } }", edges: [`Use.f ${HELP}`] },
  "a method of a type written with its package": { text: "class Use { int f() { return app.a.Tools.help(1); } }", edges: [`Use.f ${HELP}`] },
  "a method of a type of the package, before an on-demand import": {
    imports: "import app.a.*;",
    text: "class Use { int f() { return Tools.help(1); } }",
    beside: { "Many.java": "class Many {}\nclass Tools { static int help(int x) { return x; } }" },
    edges: ["Use.f calls $/Many.java Tools.help"],
  },
  "a method of a type of the package that is named like one of java.lang": {
    text: "class Use { int f() { return Character.help(1); } }",
    beside: { "Character.java": "class Character { static int help(int x) { return x; } }" },
    edges: ["Use.f calls $/Character.java Character.help"],
  },
  "a method a single static import names, whatever an on-demand one gives": {
    imports: "import static app.a.Tools.help;\nimport static app.other.Tools.*;",
    text: "class Use { int help; int f(int help) { return help(help); } java.util.function.IntSupplier g() { return () -> help(1); } }",
    edges: [`Use.f ${HELP}`, `function at line 4 ${HELP}`],
  },
  "a statically imported method the supertypes in the repo do not have": {
    imports: "import app.other.Plain;\nimport static app.a.Tools.help;",
    text: "class Use extends Plain { int f() { return help(1); } class In { int g() { return help(1); } } }",
    edges: [`Use.In.g ${HELP}`, "Use uses_type app/other/Plain.java Plain", `Use.f ${HELP}`],
  },
  "a method of a member type, an interface and an enum": {
    imports: "import app.a.*;\nimport static app.a.Tools.Inner.dig;",
    text: "class Use { int f() { return Tools.Inner.dig(1); } int g() { return dig(1); } int h() { return Unit.one(); } Color i() { return Color.first(); } }",
    edges: ["Use.f calls app/a/Tools.java Tools.Inner.dig", "Use.g calls app/a/Tools.java Tools.Inner.dig", "Use.h calls app/a/Unit.java Unit.one", "Use.i calls app/a/Color.java Color.first"],
  },
  "a creation of a type of another file, of a member type and with the package": {
    imports: "import app.a.*;",
    text: "class Use { Object f() { return new Tools(); } Object g() { return new Tools.Inner(); } Object h() { return new app.other.Plain(); } int Color; Object i() { return new Child() { }; } }",
    edges: ["Use.f calls app/a/Tools.java Tools", "Use.g calls app/a/Tools.java Tools.Inner", "Use.h calls app/other/Plain.java Plain", "Use.i calls app/a/Child.java Child"],
  },
  "a type by the package its file declares, wherever the file is": {
    imports: "import app.moved.Foo;",
    text: "class Use extends Foo { }\nclass Reads { int f() { return Foo.K + Foo.help(1); } Object g() { return new Foo(); } }",
    edges: ["Reads.f calls moved/Foo.java Foo.help", "Reads.f reads_field moved/Foo.java Foo.K", "Reads.g calls moved/Foo.java Foo", "Use uses_type moved/Foo.java Foo"],
  },
  "a supertype of a type an on-demand import gives, whatever another may inherit": {
    imports: "import app.a.Child.*;\nimport app.other.Far.*;",
    text: "class Use extends Part { }",
    edges: ["Use uses_type app/other/Far.java Far.Part"],
  },
  "a type written with its package, beside an on-demand import of a library": {
    imports: "import java.util.*;",
    text: "class Use extends app.a.Base { }\nclass Does implements app.a.Unit { }\nclass Reads { int f() { return app.moved.Foo.K; } int g() { return app.a.Tools.help(1); } Object h() { return new app.a.Base(); } java.util.function.IntUnaryOperator i() { return app.a.Tools::help; } }",
    edges: ["Does uses_type app/a/Unit.java Unit", "Reads.f reads_field moved/Foo.java Foo.K", `Reads.g ${HELP}`, "Reads.h calls app/a/Base.java Base", "Reads.i references app/a/Tools.java Tools.help", "Use uses_type app/a/Base.java Base"],
  },
  "a type of the package that is named like the first part, before the package": {
    imports: "import java.util.*;",
    text: "class Use { int f() { return app.a.Tools.help(1); } }",
    beside: { "app.java": "class app { static class a { static class Tools { static int help(int x) { return x; } } } }" },
    edges: ["Use.f calls $/app.java app.a.Tools.help"],
  },
  "a type an on-demand import gives that is named like the first part, before the package": {
    imports: "import app.lower.*;\nimport java.util.*;",
    text: "class Use { int f() { return app.a.Tools.help(1); } }",
    edges: ["Use.f calls app/lower/app.java app.a.Tools.help"],
  },
  "a type a single-type import gives that is named like the first part, before the package": {
    imports: "import app.lower.app;\nimport java.util.*;",
    text: "class Use { int f() { return app.a.Tools.help(1); } }",
    edges: ["Use.f calls app/lower/app.java app.a.Tools.help"],
  },
  "a type of a package that no type in scope is named like": {
    imports: "import app.a.*;",
    text: "class Use extends Shape.Sub { }\nclass Reads { int f() { return Shape.Sub.K + Shape.Sub.help(1); } }",
    edges: ["Reads.f calls Shape/Sub.java Sub.help", "Reads.f reads_field Shape/Sub.java Sub.K", "Use uses_type Shape/Sub.java Sub"],
  },
  "a method of a type beside an on-demand static import of a type with no variable of the name": {
    imports: "import app.a.Tools;\nimport static app.a.Tools.*;",
    text: "class Use { int f() { return Tools.help(1); } }",
    edges: [`Use.f ${HELP}`],
  },
  "a statically imported method in an anonymous class of a type that does not have it": {
    imports: "import static app.a.Tools.help;",
    text: "class Use { Object f() { return new Object() { int g() { return help(1); } }; } }",
    edges: [`g ${HELP}`],
  },
  "a creation of an inherited member type, before an imported type": {
    imports: "import app.a.Tools;\nimport app.other.Holds;",
    text: "class Use extends Holds { Object g() { return new Tools(); } }",
    edges: ["Use uses_type app/other/Holds.java Holds", "Use.g calls app/other/Holds.java Holds.Tools"],
  },
  "a method of an inherited member type, before a package of its name": {
    imports: "import app.other.Up;\nimport java.util.*;",
    text: "class Use extends Up { int f() { return app.a.Tools.help(1); } }",
    edges: ["Use uses_type app/other/Up.java Up", "Use.f calls app/other/Up.java Up.app.a.Tools.help"],
  },
};

const NOT_LINKED: Record<string, Omit<Reader, "edges"> & { edges?: string[] }> = {
  "an overloaded method and one Object has too": { imports: "import app.a.Tools;\nimport static app.a.Tools.twice;", text: "class Use { int f() { return Tools.twice(1) + twice(1); } String g() { return Tools.toString(1); } }" },
  "an inherited method, and one of a type that names a supertype": {
    imports: "import app.a.Child;\nimport static app.a.Child.above;\nimport static app.a.Child.own;",
    text: "class Use { int f() { return Child.above(1) + above(1) + Child.own(1) + own(1); } }",
  },
  "a method the language declares for an enum": { imports: "import app.a.Color;", text: 'class Use { Color f() { return Color.valueOf("RED"); } }' },
  "a method called through a value": { imports: "import app.a.Tools;", text: "class Use { int f(Tools t) { return t.size(); } int g(Tools Tools) { return Tools.size(); } }" },
  "a default method called through an interface's super": {
    imports: "import app.a.Unit;",
    text: "class Use implements Unit { int f() { return Unit.super.size(); } }",
    edges: ["Use uses_type app/a/Unit.java Unit"],
  },
  "a type of a library": { imports: "import lib.Tools;\nimport static lib.Tools.help;", text: "class Use { int f() { return Tools.help(1) + help(1); } Object g() { return new Tools(); } }" },
  "a type two on-demand imports give": { imports: "import app.a.*;\nimport app.other.*;", text: "class Use { int f() { return Tools.help(1); } Object g() { return new Tools(); } }" },
  "a method two single static imports take from two types": { imports: "import static app.a.Tools.help;\nimport static app.other.Tools.help;", text: "class Use { int f() { return help(1); } }" },
  "a method an on-demand static import gives, and one of a type such an import of a library may hide": { imports: "import app.a.Tools;\nimport static app.a.Tools.*;\nimport static lib.Vars.*;", text: "class Use { int f() { return help(1) + Tools.help(1); } }" },
  "a method of a type around the call is nearer than a static import": {
    imports: "import static app.a.Tools.help;",
    text: "class Use { int help(int x, int y) { return x; } int help(int x) { return x; } int f() { return help(1); } class In { int g() { return help(1); } } }",
  },
  "an inherited method is nearer than a static import": {
    imports: "import app.other.Helps;\nimport static app.a.Tools.help;",
    text: "class Use extends Helps { int f() { return help(1); } class In { int g() { return help(1); } } }",
    edges: ["Use uses_type app/other/Helps.java Helps"],
  },
  "a supertype outside the repo may have a method or a type of the name": {
    imports: "import app.a.Tools;\nimport app.other.Runs;\nimport static app.a.Tools.help;",
    text: "class Use extends Runs { int f() { return help(1) + Tools.help(1); } Object g() { return new Tools(); } }",
    edges: ["Use uses_type app/other/Runs.java Runs"],
  },
  "an anonymous class may inherit one": { imports: "import static app.a.Tools.help;", text: "class Use { Object f() { return new Thread() { int g() { return help(1); } }; } }" },
  "an inherited member type hides an imported type": {
    imports: "import app.a.Tools;\nimport app.other.Holds;",
    text: "class Use extends Holds { int f() { return Tools.help(1); } }",
    edges: ["Use uses_type app/other/Holds.java Holds"],
  },
  "a member type hides a package of its name": {
    imports: "import java.util.*;",
    text: "class Holds { static class app { static class a { static class Tools { static int help(int x) { return x; } } } } int f() { return app.a.Tools.help(1); } }",
  },
  "a type parameter hides an imported type": { imports: "import app.a.Tools;", text: "class Use<Tools> { int f() { return Tools.help(1); } }" },
  "a name before a dot is no package inside the file's own": {
    text: "class Use extends sub.Part { Object f() { return new sub.Part(); } int g() { return sub.Part.help(1) + sub.Part.K; } }",
    beside: { "sub/Part.java": "public class Part { public static final int K = 1; public static int help(int x) { return x; } }" },
  },
  "a type of java.lang comes before a package of its name": { text: "class Use extends Character.Sub { }\nclass Reads { int f() { return Character.Sub.K + Character.Sub.help(1); } Object g() { return new Character.Sub(); } }" },
  "a type an on-demand import of a library may give comes before a package of its name": {
    imports: "import lib.shapes.*;",
    text: "class Use extends Shape.Sub { }\nclass Reads { int f() { return Shape.Sub.K + Shape.Sub.help(1); } Object g() { return new Shape.Sub(); } }",
  },
  "a type of the package that a syntax error leaves inside another, before an on-demand import": {
    imports: "import app.other.*;",
    text: "class Use extends Lost { }\nclass Reads { int f() { return Lost.help(1); } Object g() { return new Lost(); } }",
    beside: { "Many.java": "class Many { void f() {}\nclass Lost { static int help(int x) { return x; } }" },
  },
  "a method of a type a syntax error may hide an overload of": { imports: "import app.broken.Many;", text: "class Use { int f() { return Many.help(1); } }" },
  "a method the type around the call may have, lost to a syntax error": { imports: "import static app.a.Tools.help;", text: "class Use { int f() { return help(1); } int = ; }" },
};

const READERS = [...Object.entries(LINKED), ...Object.entries(NOT_LINKED).map(([name, r]): [string, Reader] => [name, { edges: [], ...r }])];
const folderOf = (at: number): string => `use/r${at}`;

const FILES: Record<string, string> = { ".gitignore": RECORD_IGNORE, ...DECLARED };
READERS.forEach(([, r], at) => {
  const folder = folderOf(at);
  FILES[`${folder}/Use.java`] = `package ${folder.replace("/", ".")};\n${r.imports ?? ""}\n${r.text}\n`;
  for (const [name, text] of Object.entries(r.beside ?? {})) FILES[`${folder}/${name}`] = `package ${path.posix.dirname(`${folder}/${name}`).replaceAll("/", ".")};\n${text}\n`;
});

let project: string;
let commit: string;
let db: Database;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-java-cross-calls-")));
  commit = gitRepo(project, FILES);
  db = openGraphDb(project, null);
  await buildLayer(db, project, commit, "names", { force: true, strategy: "name-based" });
});

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The edges from a reader's file to other files, its own folder written `$`. A type it names outside a heritage clause is java-type-uses.test.ts's. */
function edgesOf(layer: string, at: number): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT s.qualified_name AS src, e.kind, d.path, d.qualified_name AS dst FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND s.path = ? AND d.path <> s.path AND (e.kind <> 'uses_type' OR e.hint = '<heritage>')`,
    )
    .all(layer, `${folderOf(at)}/Use.java`) as { src: string; kind: string; path: string; dst: string }[];
  return rows.map((r) => `${r.src} ${r.kind} ${r.path.replace(folderOf(at), "$")} ${r.dst}`).sort();
}

describe("by name, a name of another file links", () => {
  Object.entries(LINKED).forEach(([name, r], at) => test(name, () => expect(edgesOf("names", at)).toEqual([...r.edges].sort())));
});

describe("by name, no edge is made to", () => {
  Object.entries(NOT_LINKED).forEach(([name, r], i) => test(name, () => expect(edgesOf("names", Object.keys(LINKED).length + i)).toEqual([...(r.edges ?? [])].sort())));
});

test("a call that links is resolved, and one with no proof stays unresolved", () => {
  const states = (at: number): unknown[] => db.query("SELECT DISTINCT e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'names' AND s.path = ? AND e.dst_name = 'help'").all(`${folderOf(at)}/Use.java`);
  expect(states(0)).toEqual([{ state: "resolved" }]);
  const library = Object.keys(LINKED).length + Object.keys(NOT_LINKED).indexOf("a type of a library");
  expect(states(library)).toEqual([{ state: "unresolved" }]);
});

jdkDescribe("with javac", () => {
  test("every edge by name is one javac gives", async () => {
    await buildLayer(db, project, commit, "types", { force: true, strategy: "type-based" });
    expect(layerRow(db, "types")?.strategy).toBe("type-based");
    READERS.forEach(([name, r], at) => expect([name, edgesOf("types", at)]).toEqual([name, expect.arrayContaining(r.edges)]));
  });
});
