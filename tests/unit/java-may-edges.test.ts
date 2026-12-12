// Java's may edges by dispatch to an override (CODE_GRAPH.md, "The first may edges are dispatch to an
// override"): javac names a call's static target, and each method of a repo type below the value's
// static type that overrides it may run instead. Each expectation is read off the fixture and the Java
// Language Specification (8.4.8.1 overriding, 15.12.4.4 locating the method to invoke), call by call.
// The tests run javac from the JDK on PATH, and fail, not skip, without one when CODE_GRAPH_REQUIRE_JDK is set.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import type { ToolCall, ToolNode } from "../../src/languages/contract.ts";
import { type AdapterCall, answerCalls, OVERRIDE_RULE, runAdapter } from "../../src/languages/java/tool.ts";
import { git } from "../lib/git.ts";
import { jdkDescribe } from "../lib/jdk.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-java-may-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;
const geo = (file: string) => `src/main/java/geo/${file}`;

const FILES: Record<string, string> = {
  [geo("Shape.java")]: lines("package geo;", "", "public interface Shape {", "  double area();", "}"),
  [geo("Circle.java")]: lines("package geo;", "", "public class Circle implements Shape {", "  public double area() { return 3.0; }", "}"),
  [geo("Square.java")]: lines("package geo;", "", "public class Square implements Shape {", "  public double area() { return 4.0; }", "}"),
  // A repo class that overrides a JDK method.
  [geo("Src.java")]: lines("package geo;", "", "import java.io.InputStream;", "", "public class Src extends InputStream {", "  public int read() { return -1; }", "}"),
  [geo("Base.java")]: lines(
    "package geo;", //                    1
    "", //                                2
    "public class Base {", //             3
    "  public Base() {}", //              4
    "  public void step() {}", //         5
    "  public static void util() {}", //  6
    "  private void hidden() {}", //      7
    "  public final void fixed() {}", //  8
    "  public void run() {", //           9
    "    step();", //                     10
    "    util();", //                     11
    "    hidden();", //                   12
    "    fixed();", //                    13
    "    new Base();", //                 14
    "  }", //                             15
    "}", //                               16
  ),
  [geo("Mid.java")]: lines(
    "package geo;", //                            1
    "", //                                        2
    "public class Mid extends Base {", //         3
    "  public Mid() { super(); }", //             4
    "  public void step() { super.step(); }", //  5
    "}", //                                       6
  ),
  // Plain inherits step without declaring it; Leaf, below it, declares it.
  [geo("Plain.java")]: lines("package geo;", "", "public class Plain extends Base {}"),
  [geo("Leaf.java")]: lines("package geo;", "", "public class Leaf extends Plain {", "  public void step() {}", "}"),
  [geo("Deep.java")]: lines("package geo;", "", "public class Deep extends Mid {", "  public void step() {}", "}"),
  [geo("Box.java")]: lines("package geo;", "", "public interface Box<T> {", "  void put(T t);", "}"),
  [geo("IntBox.java")]: lines("package geo;", "", "public class IntBox implements Box<Integer> {", "  public void put(Integer i) {}", "}"),
  // An enum constant's body overrides the enum's method.
  [geo("Mood.java")]: lines(
    "package geo;", //                      1
    "", //                                  2
    "public enum Mood {", //                3
    "  HAPPY {", //                         4
    '    String hi() { return "yay"; }', // 5
    "  },", //                              6
    "  SAD;", //                            7
    "", //                                  8
    '  String hi() { return "hm"; }', //    9
    "}", //                                 10
  ),
  [geo("Use.java")]: lines(
    "package geo;", //                                       1
    "", //                                                   2
    "import java.io.IOException;", //                        3
    "import java.io.InputStream;", //                        4
    "", //                                                   5
    "public class Use {", //                                 6
    "  double total(Shape s) {", //                          7
    "    return s.area();", //                               8
    "  }", //                                                9
    "  int first(InputStream in) throws IOException {", //  10
    "    return in.read();", //                              11
    "  }", //                                                12
    "  void walk(Mid m, Leaf l) {", //                       13
    "    m.step();", //                                      14
    "    l.step();", //                                      15
    "  }", //                                                16
    "  void put(Box<Integer> b) {", //                       17
    "    b.put(1);", //                                      18
    "  }", //                                                19
    "  String feel(Mood m) {", //                            20
    "    return m.hi();", //                                 21
    "  }", //                                                22
    "  double circle(Circle c) {", //                        23
    "    return c.area();", //                               24
    "  }", //                                                25
    "  Runnable later() {", //                               26
    "    return new Runnable() {", //                        27
    "      public void run() { total(new Circle()); }", //   28
    "    };", //                                             29
    "  }", //                                                30
    "}", //                                                  31
  ),
};

type CallRow = { src: string; dst_name: string; line: number; dst: string | null; call_state: string; may: string | null };

/** Every call of the layer, with its must edge and its may edges ("path:Name.m@line", sorted, "|"-joined). */
function callRows(db: Database, layer: string): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name || '@' || d.start_line AS dst, e.call_state,
              (SELECT GROUP_CONCAT(x, '|') FROM (SELECT md.path || ':' || md.qualified_name || '@' || md.start_line || ' ' || m.rule || ' ' || m.candidates AS x
                 FROM may_edges m JOIN symbols md ON md.id = m.dst_id WHERE m.layer = e.layer AND m.src_id = e.src_id AND m.pos = e.pos ORDER BY x)) AS may
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.call_state IS NOT NULL ORDER BY e.pos`,
    )
    .all(layer) as CallRow[];
}

/** The one call named `name` on `line` of `src`'s file. */
function call(rows: CallRow[], src: string, name: string, line: number): CallRow {
  const found = rows.filter((r) => r.src.startsWith(`${src}:`) && r.dst_name === name && r.line === line);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} on line ${line} of ${src}: ${JSON.stringify(rows.filter((r) => r.dst_name === name))}`);
  return found[0]!;
}

async function built(): Promise<CallRow[]> {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES });
  const db = openGraphDb(project, null);
  try {
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    return callRows(db, "b");
  } finally {
    db.close();
  }
}

const may = (...targets: string[]) => targets.map((t) => `${t} ${OVERRIDE_RULE} ${targets.length}`).join("|");

jdkDescribe("Java may edges: dispatch to an override", () => {
  test("an interface's method through a value keeps its must edge and gets a may edge to each repo class that implements it", async () => {
    const rows = await built();
    expect(call(rows, geo("Use.java"), "area", 8)).toMatchObject({
      call_state: "resolved",
      dst: `${geo("Shape.java")}:Shape.area@4`,
      may: may(`${geo("Circle.java")}:Circle.area@4`, `${geo("Square.java")}:Square.area@4`),
    });
  });

  test("a JDK method a repo class overrides stays external and gets a may edge to the override", async () => {
    const rows = await built();
    expect(call(rows, geo("Use.java"), "read", 11)).toMatchObject({ call_state: "external", dst: null, may: may(`${geo("Src.java")}:Src.read@6`) });
  });

  test("an unqualified call dispatches on `this`: each override below the class, at any depth, and none in a class that only inherits it", async () => {
    const rows = await built();
    expect(call(rows, geo("Base.java"), "step", 10)).toMatchObject({
      call_state: "resolved",
      dst: `${geo("Base.java")}:Base.step@5`,
      may: may(`${geo("Deep.java")}:Deep.step@4`, `${geo("Leaf.java")}:Leaf.step@4`, `${geo("Mid.java")}:Mid.step@5`),
    });
  });

  test("super.m(), a static, a private or a final method, a construction and super(…) get no may edges", async () => {
    const rows = await built();
    for (const [name, line] of [["util", 11], ["hidden", 12], ["fixed", 13], ["Base", 14]] as const) {
      expect(call(rows, geo("Base.java"), name, line)).toMatchObject({ call_state: "resolved", may: null });
    }
    expect(call(rows, geo("Mid.java"), "super", 4)).toMatchObject({ call_state: "resolved", may: null });
    expect(call(rows, geo("Mid.java"), "step", 5)).toMatchObject({ call_state: "resolved", dst: `${geo("Base.java")}:Base.step@5`, may: null });
  });

  test("a class not below the value's static type is no candidate", async () => {
    const rows = await built();
    // Mid m: Deep is below Mid, Leaf is not.
    expect(call(rows, geo("Use.java"), "step", 14)).toMatchObject({ dst: `${geo("Mid.java")}:Mid.step@5`, may: may(`${geo("Deep.java")}:Deep.step@4`) });
    expect(call(rows, geo("Use.java"), "step", 15)).toMatchObject({ dst: `${geo("Leaf.java")}:Leaf.step@4`, may: null });
    // Circle c: Square implements Shape too, but is not below Circle.
    expect(call(rows, geo("Use.java"), "area", 24)).toMatchObject({ dst: `${geo("Circle.java")}:Circle.area@4`, may: null });
  });

  test("a generic interface's method gets a may edge to an override with its type argument; an enum constant's body counts", async () => {
    const rows = await built();
    expect(call(rows, geo("Use.java"), "put", 18)).toMatchObject({ dst: `${geo("Box.java")}:Box.put@4`, may: may(`${geo("IntBox.java")}:IntBox.put@4`) });
    const hi = call(rows, geo("Use.java"), "hi", 21);
    expect(hi).toMatchObject({ dst: `${geo("Mood.java")}:Mood.hi@9` });
    expect(hi.may?.split("|")).toHaveLength(1);
    expect(hi.may).toMatch(new RegExp(`^${geo("Mood.java")}:\\S*hi@5 ${OVERRIDE_RULE} 1$`));
  });

  test("the adapter lists the overriders of a call as repo declarations, and no type that only inherits the method", () => {
    const out = runAdapter({ files: new Map(Object.entries(FILES)) });
    const step = out.calls.find((c) => c.file === geo("Base.java") && c.name === "step" && c.line === 10)!;
    expect(step.answer.repo).toEqual({ file: geo("Base.java"), name: "step", start: 5, end: 5 });
    expect((step.may ?? []).map((d) => d.file).sort()).toEqual([geo("Deep.java"), geo("Leaf.java"), geo("Mid.java")]);
    // The anonymous Runnable's run() calls Use.total through the outer instance: no override of total exists.
    const total = out.calls.find((c) => c.file === geo("Use.java") && c.name === "total")!;
    expect(total.may).toBeUndefined();
    const unresolved = out.calls.filter((c) => c.answer.unresolved !== undefined && c.may !== undefined);
    expect(unresolved).toEqual([]);
  });
});

// answerCalls maps the adapter's declarations to nodes; it needs no JDK.
const FILE = "A.java";
const nodes: ToolNode[] = [
  { path: FILE, name: "area", start: 2, end: 2 },
  { path: FILE, name: "area", start: 5, end: 5 },
  { path: FILE, name: "area", start: 8, end: 8 },
];
const calls: ToolCall[] = [
  { path: FILE, pos: 100, name: "area" },
  { path: FILE, pos: 200, name: "read" },
  { path: FILE, pos: 300, name: "area" },
];
const decl = (start: number) => ({ file: FILE, name: "area", start, end: start });

test("answerCalls: may edges keep the call's state, drop a declaration with no node, repeat no node and never the must edge's", () => {
  const javac: AdapterCall[] = [
    // Resolved to line 2; the may list names line 2 again, line 5 twice, and a line no node covers.
    { file: FILE, pos: 100, line: 10, name: "area", callee: "qualified", answer: { repo: decl(2) }, may: [decl(2), decl(5), decl(5), decl(40)] },
    // External, with an override in the repo.
    { file: FILE, pos: 200, line: 11, name: "read", callee: "qualified", answer: { external: "java.io.InputStream.read" }, may: [{ file: FILE, name: "area", start: 8, end: 8 }] },
    // Unresolved: no may edges, whatever the list.
    { file: FILE, pos: 300, line: 12, name: "area", callee: "qualified", answer: { unresolved: "why" }, may: [decl(5)] },
  ];
  const answers = answerCalls({ files: new Map(), configs: new Map(), read: () => undefined, nodes, calls }, { java: "21", errors: 0, firstErrors: [], calls: javac });
  expect(answers).toEqual([{ nodes: [0], may: [{ rule: OVERRIDE_RULE, nodes: [1] }] }, { state: "external", may: [{ rule: OVERRIDE_RULE, nodes: [2] }] }, { state: "unresolved" }]);
});

test("answerCalls: a call whose overriders all have no node, or are its own target, has no may edges", () => {
  const javac: AdapterCall[] = [{ file: FILE, pos: 100, line: 10, name: "area", callee: "qualified", answer: { repo: decl(2) }, may: [decl(2), decl(40)] }];
  const answers = answerCalls({ files: new Map(), configs: new Map(), read: () => undefined, nodes, calls: [calls[0]!] }, { java: "21", errors: 0, firstErrors: [], calls: javac });
  expect(answers).toEqual([{ nodes: [0] }]);
});
