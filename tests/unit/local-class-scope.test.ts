// A class declared in a function or a block is named only there (CODE_GRAPH.md, "Edges on proof":
// no edge is wrong). Python's class statement binds its name in the function around it (The Python
// Language Reference, 4.2.2), and a Java local class is in scope only in the block around it (JLS
// 6.3). So under name-based resolution a call outside that function never resolves to the local class or
// a method of it, and a call inside the function still resolves to its own local class. Every
// expectation is read off those scoping rules, not off the graph.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { jdkTest } from "../lib/jdk.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let project: string;
beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-local-class-")));
  git(project, "init", "-q", "-b", "main");
});
afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** Builds the files, by name-based resolution unless told, and returns what each call on a line resolves to, as `name@line in path`. */
async function edgesOf(files: Record<string, string>, strategy: "name-based" | "type-based" = "name-based") {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(project, null);
  try {
    await buildLayer(db, project, sha, "a", { force: true, strategy });
    const rows = db
      .query(
        `SELECT e.dst_name AS name, s.path AS src_path, e.line AS line, d.qualified_name AS dst, d.start_line AS dst_start, d.path AS dst_path
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'a' AND e.call_state IS NOT NULL`,
      )
      .all() as { name: string; src_path: string; line: number; dst: string | null; dst_start: number | null; dst_path: string | null }[];
    return (file: string, name: string, line: number): string | null => {
      const found = rows.filter((r) => r.src_path === file && r.name === name && r.line === line);
      if (found.length !== 1) throw new Error(`${found.length} calls of ${name} on line ${line} of ${file}: ${JSON.stringify(rows)}`);
      const r = found[0]!;
      return r.dst === null ? null : `${r.dst}@${r.dst_start} in ${r.dst_path}`;
    };
  } finally {
    db.close();
  }
}

const SHAPES = lines(
  "class X:", //                 1
  "    def m(self):", //         2
  "        return 1", //         3
);

describe("Python: a class declared in a function is named only in that function", () => {
  test("a file-level call on an imported name resolves to the imported class's method, never to a function's own class of that name", async () => {
    const edgeAt = await edgesOf({
      "shapes.py": SHAPES,
      "main.py": lines(
        "from shapes import X", //       1
        "", //                           2
        "def f():", //                   3
        "    class X:", //               4
        "        def m(self):", //       5
        "            return 2", //       6
        "    return X.m(None)", //       7: f's own X
        "", //                           8
        "X.m(None)", //                  9: the imported X
      ),
    });
    expect(edgeAt("main.py", "m", 9)).toBe("X.m@2 in shapes.py");
    expect(edgeAt("main.py", "m", 7)).toBe("X.m@5 in main.py");
  });

  test("a file-level call of a name the file never binds resolves to no function's own class of that name", async () => {
    const edgeAt = await edgesOf({
      "main.py": lines(
        "def f():", //                   1
        "    class X:", //               2
        "        def m(self):", //       3
        "            return 2", //       4
        "    return X.m(None)", //       5
        "", //                           6
        "X.m(None)", //                  7: X is no name of the module
      ),
    });
    expect(edgeAt("main.py", "m", 7)).toBeNull();
    expect(edgeAt("main.py", "m", 5)).toBe("X.m@3 in main.py");
  });

  test("a module's own class and a function's class of the same name: each call resolves to the one its scope binds", async () => {
    const edgeAt = await edgesOf({
      "main.py": lines(
        "class X:", //                   1
        "    def m(self):", //           2
        "        return 1", //           3
        "", //                           4
        "def f():", //                   5
        "    class X:", //               6
        "        def m(self):", //       7
        "            return 2", //       8
        "    return X.m(None)", //       9: f's own X
        "", //                           10
        "def g():", //                   11
        "    return X.m(None)", //       12: the module's X
        "", //                           13
        "X.m(None)", //                  14: the module's X
      ),
    });
    expect(edgeAt("main.py", "m", 14)).toBe("X.m@2 in main.py");
    expect(edgeAt("main.py", "m", 12)).toBe("X.m@2 in main.py");
    expect(edgeAt("main.py", "m", 9)).toBe("X.m@7 in main.py");
  });

  test("a call in another function resolves to none of a function's own classes, and a nested function sees the one around it", async () => {
    const edgeAt = await edgesOf({
      "main.py": lines(
        "def f():", //                   1
        "    class X:", //               2
        "        def m(self):", //       3
        "            return 2", //       4
        "    def inner():", //           5
        "        return X.m(None)", //   6: f's X, through the function around
        "    return inner", //           7
        "", //                           8
        "def g():", //                   9
        "    class X:", //               10
        "        def m(self):", //       11
        "            return 3", //       12
        "    return X.m(None)", //       13: g's own X
        "", //                           14
        "def h():", //                   15
        "    return X.m(None)", //       16: no X here
      ),
    });
    expect(edgeAt("main.py", "m", 6)).toBe("X.m@3 in main.py");
    expect(edgeAt("main.py", "m", 13)).toBe("X.m@11 in main.py");
    expect(edgeAt("main.py", "m", 16)).toBeNull();
  });

  test("a construction of a function's own class still resolves to it", async () => {
    const edgeAt = await edgesOf({
      "shapes.py": SHAPES,
      "main.py": lines(
        "from shapes import X", //       1
        "", //                           2
        "def f():", //                   3
        "    class X:", //               4
        "        pass", //               5
        "    return X()", //             6
        "", //                           7
        "X()", //                        8
      ),
    });
    expect(edgeAt("main.py", "X", 6)).toBe("X@4 in main.py");
    expect(edgeAt("main.py", "X", 8)).toBe("X@1 in shapes.py");
  });
});

// Java's name-based resolution resolves a call only on a target the extractor proves (ExtractedEdge.target), and
// a name a local class takes is proven for a creation alone; these tests guard that no call outside
// the class's scope ever reaches it or its method, whatever the resolver offers.
describe("Java: a local class is named only in the block around it", () => {
  const LOCAL = "X@5 in garden/Main.java";
  const LOCAL_M = "X.m@5 in garden/Main.java";

  test("a call outside the method resolves to neither its local class nor a method of it", async () => {
    const edgeAt = await edgesOf({
      "garden/Main.java": lines(
        "package garden;", //                           1
        "", //                                          2
        "class Main {", //                              3
        "  void f() {", //                              4
        "    class X { static int m() { return 2; } }", // 5
        "    new X();", //                              6: f's local X
        "    X.m();", //                                7
        "  }", //                                       8
        "", //                                          9
        "  void g() {", //                              10
        "    X.m();", //                                11: no X in scope here
        "    new X();", //                              12
        "  }", //                                       13
        "}", //                                         14
      ),
    });
    expect(edgeAt("garden/Main.java", "m", 11)).toBeNull();
    expect(edgeAt("garden/Main.java", "X", 12)).toBeNull();
    // Inside the method the creation is the local class's, and any other edge may only be to it too.
    expect(edgeAt("garden/Main.java", "X", 6)).toBe(LOCAL);
    expect([null, LOCAL_M]).toContain(edgeAt("garden/Main.java", "m", 7));
  });

  test("a top-level class and a local class of the same name: a call outside the method never resolves to the local one", async () => {
    const edgeAt = await edgesOf({
      "garden/Main.java": lines(
        "package garden;", //                           1
        "", //                                          2
        "class Main {", //                              3
        "  void f() {", //                              4
        "    class X { static int m() { return 2; } }", // 5
        "    new X();", //                              6: f's local X
        "  }", //                                       7
        "", //                                          8
        "  void g() {", //                              9
        "    X.m();", //                                10: the top-level X
        "    new X();", //                              11
        "  }", //                                       12
        "}", //                                         13
        "", //                                          14
        "class X { static int m() { return 1; } }", //  15
      ),
    });
    expect([null, "X.m@15 in garden/Main.java"]).toContain(edgeAt("garden/Main.java", "m", 10));
    expect([null, "X@15 in garden/Main.java"]).toContain(edgeAt("garden/Main.java", "X", 11));
    expect(edgeAt("garden/Main.java", "X", 6)).toBe(LOCAL);
  });

  const SCOPES = lines(
    "package garden;", //                             1
    "", //                                            2
    "class Main {", //                                3
    "  static class Y { }", //                        4
    "  Main() {", //                                  5
    "    new X();", //                                6: before the local X, the top-level one
    "    class X { X again() { return new X(); } }", // 7: its own scope holds its declaration
    "    { new X(); }", //                            8
    "    Runnable r = () -> new X();", //             9
    "    class Y { }", //                             10
    "    new Y();", //                                11: nearer than the member type
    "  }", //                                         12
    "  void f(int n) {", //                           13
    "    { class X { } }", //                         14
    "    new X();", //                                15: that block has ended
    "    new Y();", //                                16: the member type
    "    switch (n) {", //                            17
    "      case 1: class X { } new X(); break;", //   18
    "      default: new X();", //                     19: another group of the switch
    "    }", //                                       20
    "  }", //                                         21
    "  <X> void g() { new X(); }", //                 22: a type parameter
    "  void h() {", //                                23
    "    class X { }", //                             24
    "    new Object() { void k() { new X(); } };", // 25: what the anonymous class is below may have an X
    "    class Low extends far.Base { void k() { new X(); } }", // 26: so may far.Base
    "    class Z { class X { } void k() { new X(); } }", // 27: Z's own member type
    "  }", //                                         28
    "}", //                                           29
    "class X { }", //                                 30
  );

  test("a creation is of the class whose scope it is in: from its declaration to the end of its block (JLS 6.3)", async () => {
    const edgeAt = await edgesOf({ "garden/Main.java": SCOPES });
    const created = (name: string, line: number) => edgeAt("garden/Main.java", name, line)?.replace(" in garden/Main.java", "") ?? null;
    expect([6, 7, 8, 9, 15, 18, 19, 22, 25, 26].map((line) => [line, created("X", line)])).toEqual([
      [6, "X@30"],
      [7, "X@7"],
      [8, "X@7"],
      [9, "X@7"],
      [15, "X@30"],
      [18, "X@18"],
      [19, "X@30"],
      [22, null],
      [25, null],
      [26, null],
    ]);
    expect([created("Y", 11), created("Y", 16), created("X", 27)]).toEqual(["Y@10", "Main.Y@4", "Z.X@27"]);
  });

  jdkTest("javac says the same, and proves what an anonymous class and a missing superclass leave open where it can", async () => {
    const edgeAt = await edgesOf({ "garden/Main.java": SCOPES }, "type-based");
    const created = (name: string, line: number) => edgeAt("garden/Main.java", name, line)?.replace(" in garden/Main.java", "") ?? null;
    expect([6, 7, 8, 9, 15, 18, 19, 22, 25, 26].map((line) => created("X", line))).toEqual(["X@30", "X@7", "X@7", "X@7", "X@30", "X@18", "X@30", null, "X@24", null]);
  });

  const MEMBERS = lines(
    "package garden;", //                                                           1
    "class Out extends far.Base {", //                                              2
    "  static class M { }", //                                                      3
    "  Object own() { return new M(); }", //                                        4
    "  Object other() { return new N(); }", //                                      5: far.Base may have an N
    "  static class In { Object up() { return new M(); } }", //                     6
    "  static class Low extends far.Base { Object up() { return new M(); } }", //   7: far.Base may have an M
    "  static class Near extends far.Base { static class M { } Object own() { return new M(); } }", // 8
    "  static class Two extends In { static class M { } Object own() { return new M(); } }", // 9
    "  static class Three extends Two { Object own() { return new M(); } }", //     10: the M of Two
    "}", //                                                                         11
    "class N { }", //                                                               12
    "class Top { static class M { } }", //                                          13
    "class Hides extends Top { static class M { } Object own() { return new M(); } }", // 14
    "class Below extends Hides { Object own() { return new M(); } }", //            15
    "class Keeps { private static class N { } }", //                                16
    "class Under extends Keeps { Object own() { return new N(); } }", //            17: a private one is not inherited
  );
  const MADE: [number, string, string | null][] = [
    [4, "M", "Out.M@3"],
    [5, "N", null],
    [6, "M", "Out.M@3"],
    [7, "M", null],
    [8, "M", "Out.Near.M@8"],
    [9, "M", "Out.Two.M@9"],
    [10, "M", "Out.Two.M@9"],
    [14, "M", "Hides.M@14"],
    [15, "M", "Hides.M@14"],
    [17, "N", "N@12"],
  ];

  test("a member type is the one the class itself declares, whatever that class extends (JLS 8.5)", async () => {
    const edgeAt = await edgesOf({ "garden/Out.java": MEMBERS });
    expect(MADE.map(([line, name]) => [line, name, edgeAt("garden/Out.java", name, line)?.replace(" in garden/Out.java", "") ?? null])).toEqual(MADE);
  });

  jdkTest("javac makes no creation another class's", async () => {
    const edgeAt = await edgesOf({ "garden/Out.java": MEMBERS }, "type-based");
    for (const [line, name, made] of MADE) expect([null, made]).toContain(edgeAt("garden/Out.java", name, line)?.replace(" in garden/Out.java", "") ?? null);
  });
});
