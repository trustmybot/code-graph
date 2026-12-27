// What a stray line on a helper's standard output, an error at one place and an early end cost Go and
// Java (rust/tools/src/marked.rs; CODE_GRAPH.md, "Name-based and type-based resolution"): a stray line
// costs nothing, an error costs its place or its file, an early end what was not yet answered, and the
// layer's note says what was lost and how much. Where real code makes a tool fail, the error is the
// tool's own: javac runs out of stack on an expression nested deep enough. Go's type checker is not
// known to fail on any code, so a copy of the helper that panics at a name stands in for it. A
// stand-in for the helper, or for `java`, prints the stray lines and ends early.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { toolsFolder } from "../../src/languages/tool-kit.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { jdkDescribe } from "../lib/jdk.ts";
import { SRC } from "../lib/paths.ts";
import { privateStateDir } from "../lib/private-folder.ts";
import { gitRepo } from "../lib/project.ts";

setDefaultTimeout(120_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
if (!HAS_GO) console.warn("skipped: the tests of helper-failures.test.ts that need go: none on PATH");
const which = (program: string): string => spawnSync("sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).stdout.trim();
const JAVA = which("java");

let scratch: string;
let state: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-helper-failures-")));
  state = privateStateDir();
  setEnv("CODE_GRAPH_STATE_DIR", state);
});
afterEach(() => {
  restoreEnv();
  for (const dir of [scratch, state]) rmSync(dir, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** Each call of the graph as "file caller > name: target or state (reason)", by place, and the layer's note; `targetLine` adds the target's line, which tells overloads apart, and `references` the method references. */
type Built = { calls: string[]; may: string[]; note: string | null };

let repos = 0;
async function index(files: Record<string, string>, targetLine = false, references = false): Promise<Built> {
  const dir = path.join(scratch, `repo${repos++}`);
  const sha = gitRepo(dir, { ".gitignore": ".code-graph/\n", ...files });
  const db = openGraphDb(dir, null);
  try {
    const stats = await buildLayer(db, dir, sha, "b", { force: true, strategy: "type-based" });
    const rows = db
      .query(
        `SELECT s.path, s.qualified_name AS caller, e.dst_name AS name, d.qualified_name${targetLine ? " || ':' || d.start_line" : ""} AS target, e.call_state AS state, e.reason, e.strategy
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.call_state IS NOT NULL ${references ? "OR e.kind = 'references'" : ""} ORDER BY s.path, e.pos`,
      )
      .all() as { path: string; caller: string; name: string; target: string | null; state: string; reason: string | null; strategy: string }[];
    const may = db
      .query("SELECT s.qualified_name || ' may ' || d.qualified_name AS edge FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id ORDER BY 1")
      .all() as { edge: string }[];
    return {
      calls: rows.map((r) => `${r.path} ${r.caller} > ${r.name}: ${r.target ?? r.state}${r.reason === null ? "" : ` (${r.reason})`}${r.strategy === "type-based" ? "" : ` ${r.strategy}`}`),
      may: may.map((m) => m.edge),
      note: stats.strategyNote,
    };
  } finally {
    db.close();
  }
}

/** Writes a shell script a stand-in runs as. */
function script(file: string, ...body: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines("#!/bin/sh", ...body));
  chmodSync(file, 0o755);
}

/**
 * The end of a stand-in's script that runs `command` and passes its lines on: with text no line end
 * follows before the first, a stray line before, between and after the others.
 */
const STRAY = (command: string): string[] => [`printf 'warming up'`, `${command} | while IFS= read -r line; do printf '%s\\n' "$line"; echo '{"calls":[]} stray'; done`, "echo done"];
/** The same, that passes on the answers of the first file and is then killed. */
const CUT = (command: string): string[] => [`${command} | { n=0; while IFS= read -r line; do printf '%s\\n' "$line"; case "$line" in *'"calls":'*) break ;; esac; done; }`, "echo no memory left >&2", "kill -9 $$"];

describe.skipIf(!HAS_GO || process.platform === "win32")("Go's helper", () => {
  const LOOM = {
    "go.mod": lines("module example.test/loom", "", "go 1.22"),
    "a.go": lines("package loom", "", "type Yarn interface{ Spin() int }", "", "func Weave(y Yarn) int { return knot() + y.Spin() }"),
    "b.go": lines("package loom", "", "type Wool struct{}", "", "func (w Wool) Spin() int { return 1 }", "", "func knot() int { return tie(2) }", "", "func tie(n int) int { return len(make([]int, n)) }"),
  };
  const WHOLE = [
    "a.go Weave > knot: knot", //
    "a.go Weave > Spin: Yarn.Spin",
    "b.go knot > tie: tie",
    "b.go tie > len: external",
    "b.go tie > make: external",
  ];
  const MAY = ["Weave may Wool.Spin"];

  /** Builds the helper by an index of its own, then puts what `stand` writes in its place, which gets the path of the real one. */
  async function standIn(stand: (at: string, real: string) => void): Promise<void> {
    expect(await index(LOOM)).toEqual({ calls: WHOLE, may: MAY, note: null });
    const folder = path.join(toolsFolder(state), "gotypes");
    const at = path.join(folder, readdirSync(folder)[0]!, "gotypes");
    const real = `${at}-real`;
    renameSync(at, real);
    stand(at, real);
  }

  /** A stand-in whose copy of the helper runs `step`, a Go statement, where `anchor` ends. */
  const patched = (...patches: [anchor: string, step: string][]): Promise<void> =>
    standIn((at) => {
      let source = readFileSync(path.join(SRC, "languages", "go", "gotypes.go"), "utf8");
      for (const [anchor, step] of patches) {
        expect(source.split(anchor)).toHaveLength(2);
        source = source.replace(anchor, () => `${anchor}\n${step}\n`);
      }
      const work = path.join(scratch, "patched");
      mkdirSync(work, { recursive: true });
      writeFileSync(path.join(work, "gotypes.go"), source);
      writeFileSync(path.join(work, "go.mod"), "module code-graph.invalid/gotypes\n\ngo 1.22\n");
      const built = spawnSync("go", ["build", "-buildvcs=false", "-o", at, "."], { cwd: work, encoding: "utf8" });
      expect(built.stderr).toBe("");
    });

  const ASKED = "func (r *run) answer(ce *ast.CallExpr, ident *ast.Ident, f *ast.File, c *checked, own map[*types.Var]bool) answer {";
  const CHECKED = "failure = guarded(func() {";

  test("a stray line before, between and after the answers changes no edge", async () => {
    await standIn((at, real) => script(at, ...STRAY(`"${real}" "$@"`)));
    expect(await index(LOOM)).toEqual({ calls: WHOLE, may: MAY, note: null });
  });

  test("a panic at one call costs that call", async () => {
    await patched([ASKED, 'if ident != nil && ident.Name == "tie" { panic("knotted") }']);
    const { calls, may, note } = await index(LOOM);
    expect(calls).toEqual(WHOLE.map((call) => (call === "b.go knot > tie: tie" ? "b.go knot > tie: unresolved (tool-error)" : call)));
    expect(may).toEqual(MAY);
    expect(note).toBe(
      "go: Go's type checker (go/types): it failed at some places, and the rest keep their type-based answers: 1 call in 1 file got no answer and is stored unresolved, such as `tie` at b.go:7 (knotted)",
    );
  });

  test("a panic in the search for may edges leaves the call's answer", async () => {
    await patched(["func (r *run) implementers(ce *ast.CallExpr, c *checked) []declared {", 'if sel, ok := ce.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Spin" { panic("knotted") }']);
    const { calls, may, note } = await index(LOOM);
    expect(calls).toEqual(WHOLE);
    expect(may).toEqual([]);
    expect(note).toContain("1 place could not be read for may edges, such as a.go:5 (knotted)");
  });

  /** Panics when the type checker is given a body of the function `name`. */
  const atBody = (name: string): string => `for _, f := range files { for _, d := range f.Decls { if fd, ok := d.(*ast.FuncDecl); ok && fd.Body != nil && fd.Name.Name == "${name}" { panic("knotted") } } }`;

  test("a panic of the type checker at one file costs its calls, and its declarations still answer the others'", async () => {
    await patched([CHECKED, atBody("tie")]);
    const { calls, may, note } = await index(LOOM);
    expect(calls).toEqual([...WHOLE.slice(0, 2), "b.go knot > tie: unresolved (tool-error)", "b.go tie > len: unresolved (tool-error)", "b.go tie > make: unresolved (tool-error)"]);
    expect(may).toEqual(MAY);
    expect(note).toContain("3 calls in 1 file got no answer and are stored unresolved, such as `tie` at b.go:7 (knotted)");
  });

  test.each([
    ["", "b.go"],
    ["under a //line directive that names a file of no Go code, ", "b.go"],
    ["under a //line directive that names another file of the package, ", "a.go"],
  ])("so when only its bodies use the file's imports, %sas in %s", async (directive, named) => {
    await patched([CHECKED, atBody("tie")]);
    const head = directive === "" ? [] : [`//line ${directive.includes("no Go") ? "knots.y" : named}:40`];
    const b = lines("package loom", "", 'import "strings"', "", ...head, "type Wool struct{}", "", "func (w Wool) Spin() int { return 1 }", "", "func knot() int { return tie(2) }", "", 'func tie(n int) int { return len(strings.Repeat("x", n)) }');
    const { calls, may, note } = await index({ ...LOOM, "b.go": b });
    expect(calls).toEqual([...WHOLE.slice(0, 2), "b.go knot > tie: unresolved (tool-error)", "b.go tie > len: unresolved (tool-error)", "b.go tie > Repeat: unresolved (tool-error)"]);
    expect(may).toEqual(MAY);
    expect(note).toContain(`3 calls in 1 file got no answer and are stored unresolved, such as \`tie\` at b.go:${9 + head.length} (knotted)`);
  });

  test("a call into generated code goes to the file on disk, whatever its //line directives name", async () => {
    const b = LOOM["b.go"].replace("type Wool", "//line knots.y:40\ntype Wool");
    expect(await index({ ...LOOM, "b.go": b })).toEqual({ calls: WHOLE, may: MAY, note: null });
  });

  test("a package it panics at whatever is left out costs that package; the others keep their answers", async () => {
    await patched([CHECKED, 'if strings.HasSuffix(path, "/dye") { panic("knotted") }']);
    const { calls, note } = await index({ ...LOOM, "dye/dye.go": lines("package dye", "", "func Dip() int { return red() }", "", "func red() int { return 1 }") });
    expect(calls).toEqual([...WHOLE, "dye/dye.go Dip > red: unresolved (tool-error)"]);
    expect(note).toContain("1 call in 1 file got no answer and is stored unresolved, such as `red` at dye/dye.go:3 (knotted); 1 package could not be read, so calls into it are unresolved, such as example.test/loom/dye (knotted)");
  });

  test("a helper that ends midway keeps the files it had answered", async () => {
    await standIn((at, real) => script(at, ...CUT(`"${real}" "$@"`)));
    const { calls, may, note } = await index(LOOM);
    expect(calls).toEqual([...WHOLE.slice(0, 2), "b.go knot > tie: unresolved (tool-error)", "b.go tie > len: unresolved (tool-error)", "b.go tie > make: unresolved (tool-error)"]);
    expect(may).toEqual(MAY);
    expect(note).toBe(
      "go: Go's type checker (go/types): it ended before it had answered every file, and the rest keep their type-based answers: 3 calls in 1 file got no answer and are stored unresolved, such as `tie` at b.go:7 (no memory left)",
    );
  });

  test("a helper that ends before its first answer leaves Go to name-based resolution", async () => {
    await standIn((at) => script(at, "echo no memory left >&2", "exit 2"));
    const { calls, note } = await index(LOOM);
    expect(calls).toContain("b.go knot > tie: tie name-based");
    expect(note).toBe("go: Go's type checker (go/types) failed (the Go helper failed: no memory left), so name-based resolution");
  });
});

jdkDescribe("javac's adapter", () => {
  /** An expression javac runs out of a small stack at, nested less deep than the graph's own parser reads. */
  const DEEP = `new StringBuilder()${".append(1)".repeat(900)}.length()`;
  const HARBOR = {
    "Boat.java": lines("class Boat {", "  int sail() { return row() + new Dock().depth(); }", "  int row() { return 1; }", "}"),
    "Dock.java": lines("class Dock {", "  int depth() { return tide(); }", "  int tide() { return 2; }", "}"),
    "Pier.java": lines("class Pier extends Dock {", "  int depth() { return Math.max(tide(), 3); }", "}"),
  };
  const WHOLE = [
    "Boat.java Boat.sail > row: Boat.row", //
    "Boat.java Boat.sail > Dock: Dock",
    "Boat.java Boat.sail > depth: Dock.depth",
    "Dock.java Dock.depth > tide: Dock.tide",
    "Pier.java Pier.depth > max: external",
    "Pier.java Pier.depth > tide: Dock.tide",
  ];
  const MAY = ["Boat.sail may Pier.depth"];
  const HEAD = "java: javac: it failed at some places, and the rest keep their type-based answers: ";

  /** Puts a script named `java` first on PATH; it is given the version's request as the real one is. */
  function standIn(...body: string[]): void {
    const dir = path.join(scratch, "bin");
    script(path.join(dir, "java"), `if [ "$1" = -version ]; then exec "${JAVA}" -version; fi`, ...body);
    setEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
  }

  /** A `java` whose threads have a small stack. */
  const smallStack = (size = "400k"): void => standIn(`exec "${JAVA}" -Xss${size} "$@"`);

  /** A `java` that runs a copy of the adapter with `step`, a Java statement, where `anchor` ends. */
  function patched(anchor: string, step: string, ...options: string[]): void {
    const source = readFileSync(path.join(SRC, "languages", "java", "javac_links.java"), "utf8");
    expect(source.split(anchor)).toHaveLength(2);
    const copy = path.join(scratch, "patched", "javac_links.java");
    mkdirSync(path.dirname(copy), { recursive: true });
    writeFileSync(copy, source.replace(anchor, () => `${anchor}\n${step}\n`));
    standIn("shift", `exec "${JAVA}" ${options.join(" ")} "${copy}" "$@"`);
  }

  beforeAll(async () => {
    expect(JAVA).not.toBe("");
  });

  test("a repo javac reads whole has every answer and no note, a module declared in a file of another name among them", async () => {
    expect(await index({ ...HARBOR, "Yard.java": lines("module yard {", "}") })).toEqual({ calls: WHOLE, may: MAY, note: null });
    expect(await index(HARBOR)).toEqual({ calls: WHOLE, may: MAY, note: null });
  });

  test("the JVM's own log on standard output changes no edge", async () => {
    setEnv("JAVA_TOOL_OPTIONS", "-Xlog:gc -Xmx64m");
    expect(await index(HARBOR)).toEqual({ calls: WHOLE, may: MAY, note: null });
  });

  test.skipIf(process.platform === "win32")("a stray line before, between and after the answers changes no edge", async () => {
    standIn(...STRAY(`"${JAVA}" "$@"`));
    expect(await index(HARBOR)).toEqual({ calls: WHOLE, may: MAY, note: null });
  });

  /** The members of a type `name` that hold a chain of constants too deep for javac with the JDK as it is. */
  const chained = (name: string, type: string, last: string): string[] => [...Array.from({ length: 6000 }, (_, i) => `  static final ${type} T${i} = ${name}.T${i + 1} + 1;`), `  static final ${type} T6000 = ${last};`];

  test("a method's body javac runs out of stack at with the JDK as it is costs its file's calls", async () => {
    const tide = lines("class Tide {", "  int rise() { return fall(); }", "  static int fall() { return 1; }", "  void flow() { class Sea {", ...chained("Sea", "int", "1"), "  } }", "}");
    const { calls, may, note } = await index({ ...HARBOR, "Tide.java": tide, "Zone.java": lines("class Zone {", "  int at() { return Tide.fall(); }", "}") });
    expect(calls).toEqual([...WHOLE, "Tide.java Tide.rise > fall: unresolved (tool-error)", "Zone.java Zone.at > fall: Tide.fall"]);
    expect(may).toEqual(MAY);
    expect(note).toBe(`${HEAD}1 call in 1 file got no answer and is stored unresolved, such as \`fall\` at Tide.java:2 (StackOverflowError)`);
  });

  test("a method javac runs out of stack at costs its file's calls, and the file's declarations still answer the others'", async () => {
    smallStack();
    const dock = lines("class Dock {", "  int depth() { return tide(); }", "  int tide() {", `    return ${DEEP}; }`, "}");
    const { calls, may, note } = await index({ "Boat.java": HARBOR["Boat.java"], "Dock.java": dock, "Pier.java": HARBOR["Pier.java"], "Yard.java": lines("module yard {", "}") });
    expect(calls.filter((call) => !call.startsWith("Dock.java"))).toEqual(WHOLE.filter((call) => !call.startsWith("Dock.java")));
    const lost = calls.filter((call) => call.startsWith("Dock.java"));
    expect(lost).toContain("Dock.java Dock.depth > tide: unresolved (tool-error)");
    expect(lost.every((call) => call.endsWith(": unresolved (tool-error)"))).toBe(true);
    expect(may).toEqual(MAY);
    expect(note).toBe(`${HEAD}${lost.length} calls in 1 file got no answer and are stored unresolved, such as \`tide\` at Dock.java:2 (StackOverflowError)`);
  });

  test("fields, enum constants with a body and initializers it fails at are left out, and their declarations keep their lines", async () => {
    smallStack();
    const kind = lines("enum Kind {", `  A { int up() { return ${DEEP}; } },`, "  B { int up() { return 2; } };", `  static final int[] SIZES = { ${DEEP} };`, `  static { int n = ${DEEP}; }`, "  int up() { return 0; }", "}");
    const { calls, may, note } = await index({ "Kind.java": kind, "Use.java": lines("class Use {", "  int use(Kind k) { return k.up() + Kind.SIZES.length + go(); }", "  int go() { return 1; }", "}") });
    expect(calls.filter((call) => call.startsWith("Use.java"))).toEqual(["Use.java Use.use > up: Kind.up", "Use.java Use.use > go: Use.go"]);
    expect(may).toEqual(["Use.use may up", "Use.use may up"]);
    expect(note).toContain("(StackOverflowError)");
    expect(note).not.toContain("could not be read");
  });

  /** The other files' calls each choose among overloads by whether a constant fits a narrower type (JLS 15.25). */
  test.each([
    ["a method's body", `  static int sound() { return ${DEEP}; }`],
    ["a field that is no constant", `  static Object sound = ${DEEP};`],
    ["a static initializer after a comment with a brace", `  static /* { */ { int sound = ${DEEP}; }`],
    ["a body whose brace is a Unicode escape", `  static int sound() \\u007b if (1 > 0) { return 1; } return ${DEEP}; \\u007d`],
  ])("a file it fails at in %s keeps its declarations and the values of its constants, which decide the calls of other files", async (_, fails) => {
    smallStack();
    const big = lines(
      "package p;",
      "public class Big {",
      "  public static final int BIG = 1 << 16, SMALL = 1 << 3, MINUS = -1;",
      "  public static final short SHORT = (short) (1 << 9);",
      "  public static final char LETTER = 'a' + 100;",
      "  public static final boolean WIDE = BIG > SMALL;",
      "  protected final int held = 1 << 16;",
      "  public interface Marks { int TOP = 1 << 16; int LOW = 1 << 3; class Inner { public static final int DEEPER = 1 << 16; } }",
      "  public @interface Tag { int TOP = 1 << 16; }",
      "  public static final String WORD = \"a\" + (char) 98;",
      "  public static final java.lang.String AGAIN = WORD + 'c';",
      "  public static final int BY_WORD = WORD == \"ab\" ? 1 : 70000;",
      fails,
      "  public static int own() { return 1; }",
      "}",
    );
    const chosen: [first: string, second: string, type: string][] = [
      ["b", "Big.BIG", "int"],
      ["s", "Big.BIG", "int"],
      ["h", "Big.BIG", "int"],
      ["b", "Big.SMALL", "byte"],
      ["s", "Big.SMALL", "short"],
      ["h", "Big.SMALL", "char"],
      ["b", "Big.MINUS", "byte"],
      ["h", "Big.MINUS", "int"],
      ["b", "Big.SHORT + 1", "int"],
      ["s", "Big.SHORT + 1", "short"],
      ["b", "Big.LETTER + 1", "int"],
      ["s", "Big.LETTER + 1", "short"],
      ["b", "(Big.WIDE ? 70000 : 1)", "int"],
      ["b", "held", "int"],
      ["b", "Big.Marks.TOP", "int"],
      ["b", "Big.Marks.LOW", "byte"],
      ["b", "Big.Marks.Inner.DEEPER", "int"],
      ["b", "Big.Tag.TOP", "int"],
      ["b", "Big.BY_WORD", "byte"],
      ["b", '(Big.WORD == "ab" ? 1 : 70000)', "byte"],
      ["b", '(Big.AGAIN == "abc" ? 70000 : 1)', "int"],
    ];
    // The overload for each type is on its own line of Use.java, from line 4.
    const types = ["byte", "short", "char", "int"];
    const use = lines("package q;", "import p.Big;", "class Use extends Big {", ...types.map((type) => `  static void f(${type} x) {}`), ...chosen.map(([first, second], i) => `  void at${i}(boolean c, byte b, short s, char h) { f(c ? ${first} : ${second}); }`), "}");
    // `own` is Big's, and Other's when Big's declaration is lost.
    const other = lines("package q;", "public class Other { public static int own(Object... x) { return 2; } }");
    const user = lines("package q;", "import static p.Big.*;", "import static q.Other.*;", "class User { int use() { return own(); } }");
    const { calls } = await index({ "p/Big.java": big, "q/Other.java": other, "q/Use.java": use, "q/User.java": user }, true);
    expect(calls).toContain(`q/User.java User.use > own: Big.own:${big.split("\n").findIndex((line) => line.includes(" own()")) + 1}`);
    expect(calls.filter((call) => call.startsWith("q/Use.java"))).toEqual(chosen.map(([, , type], i) => `q/Use.java Use.at${i} > f: Use.f:${4 + types.indexOf(type)}`));
  });

  test.skipIf(process.platform === "win32")("a repo javac reads whole is read once", async () => {
    const readings = path.join(scratch, "readings");
    patched("for (CompilationUnitTree cu : task.parse()) units.add(cu);", `Files.write(Paths.get(${JSON.stringify(readings)}), List.of("read"), java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);`);
    expect(await index(HARBOR)).toEqual({ calls: WHOLE, may: MAY, note: null });
    expect(readFileSync(readings, "utf8")).toBe("read\n");
  });

  /** Files whose calls javac could answer wrongly for want of `p/Left.java` and `p/Fn.java`, which hold the types and members they name. */
  const beside = (depth: number): Record<string, string> => {
    const deep = `static int deep() { return ${"(".repeat(depth)}1${")".repeat(depth)}; }`;
    return {
      "p/Fn.java": lines("package p;", "public interface Fn {", "  int go();", `  ${deep}`, "}"),
      "p/Left.java": lines("package p;", "public class Left {", "  public static int own() { return 1; }", "  public static int max(int a, int b) { return a; }", `  ${deep}`, "}"),
      "p/Runs.java": lines("package p;", "class Runs {", "  static void run(Runnable r) {}", "  static void run(Fn f) {}", "  int one() { return 1; }", "  void go() { run(this::one); }", "}"),
      "q/Maths.java": lines("package q;", "import static java.lang.Math.*;", "import static p.Left.*;", "class Maths {", "  int most() { return max(1, 2); }", "}"),
      "q/Other.java": lines("package q;", "public class Other {", "  public static int own(Object... x) { return 2; }", "}"),
      "q/User.java": lines("package q;", "import static p.Left.*;", "import static q.Other.*;", "class User {", "  int use() { return own(); }", "}"),
    };
  };

  test("a file nested deeper than code-graph reads is not given to javac: a call that may mean its members is unresolved", async () => {
    const { calls, note } = await index(beside(1100));
    expect(calls).toEqual(["p/Runs.java Runs.go > run: unresolved", "q/Maths.java Maths.most > max: unresolved", "q/User.java User.use > own: unresolved"]);
    expect(note).toBe("2 files are nested deeper than 1000 levels; not parsed, such as p/Fn.java");
  });

  /** `p/List.java`, `p/Fn.java` and `p/Up.java`, each nested deeper than code-graph reads, and one more name of each: a second type in a file, a member type and a field. */
  const deepBeside = (files: Record<string, string>): Record<string, string> => {
    const deep = `static int deep() { return ${"(".repeat(1100)}1${")".repeat(1100)}; }`;
    return {
      "p/List.java": lines("package p;", "public class List {", "  public static List of() { return null; }", "  public int size() { return 1; }", `  ${deep}`, "}", "class Record { static int tally() { return 1; } }"),
      "p/Fn.java": lines("package p;", "public interface Fn {", "  int go();", `  ${deep}`, "}"),
      "p/Up.java": lines("package p;", "public class Up {", "  /* a brace, { */ static class Node { static int id() { return 1; } }", "  public static StringBuilder out;", "  public static int max(int a, int b) { return a; }", `  ${deep}`, "}"),
      ...files,
    };
  };
  const inP = (name: string, imports: string, ...body: string[]): Record<string, string> => ({ [`p/${name}.java`]: lines("package p;", imports, `class ${name} {`, ...body, "}") });
  const RUNS = ["  static int run(Runnable r) { return 1; }", '  static String run(Fn f) { return ""; }', "  static void put(int i) {}", "  static void put(String s) {}", "  static int one() { return 1; }"];

  // Each call means what the left-out file declares, by the rule named; javac, without it, finds another.
  test.each<[string, Record<string, string>, string[]]>([
    ["a type of the package before an on-demand import's (JLS 6.4.1)", inP("User", "import java.util.*;", "  int a() { return List.of().size(); }", "  List made() { return null; }", "  int b() { return made().size(); }"), ["of: unresolved", "size: unresolved", "made: User.made", "size: unresolved"]],
    ["a type of the package before java.lang's (7.3)", inP("User", "", "  int a() { return Record.tally(); }", "  void b(Record r) { r.toString(); }"), ["tally: unresolved", "toString: unresolved"]],
    ["the type of a method's result in another file", { ...inP("User", "import java.util.*;", "  public static List made() { return null; }"), "q/Far.java": lines("package q;", "class Far {", "  int a() { return p.User.made().size(); }", "}") }, ["made: unresolved", "size: unresolved"]],
    ["an overload that takes a type of it, given a lambda (15.12.2)", inP("User", "", ...RUNS, "  void a() { run(() -> one()); }"), ["run: unresolved", "one: User.one"]],
    ["an overload chosen by the type of such a call, and of a `var` it gives", inP("User", "", ...RUNS, "  void a() { put(run(() -> one())); }", "  void b() { var x = run(() -> one()); put(x); }"), ["put: unresolved", "run: unresolved", "one: User.one", "run: unresolved", "one: User.one", "put: unresolved"]],
    ["a method reference to a method with an overload that takes a type of it", inP("User", "", "  static Object at(Object o) { return o; }", "  static Object at(Fn f) { return f; }", "  Object a() { return (java.util.function.Function<String, Object>) User::at; }"), ["at: null"]],
    ["a method an on-demand static import gives through a type below it (7.5.4)", { "p/Low.java": lines("package p;", "public class Low extends Up {}"), "q/User.java": lines("package q;", "import static java.lang.Math.*;", "import static p.Low.*;", "class User {", "  int a() { return max(1, 2) + abs(3); }", "}") }, ["max: unresolved", "abs: external"]],
    ["a variable a single static import gives (7.5.3)", { "q/User.java": lines("package q;", "import static java.lang.System.*;", "import static p.Up.out;", "class User {", "  void a() { out.append(1); out.toString(); }", "}") }, ["append: unresolved", "toString: unresolved"]],
    ["a member type inherited from it, before the package's (8.5)", { "p/Node.java": lines("package p;", "class Node { static int id() { return 2; } }"), "p/User.java": lines("package p;", "class User extends Up {", "  int a() { return Node.id(); }", "}") }, ["id: unresolved"]],
  ])("javac's answer is not taken where a file nested too deeply may declare %s", async (_, files, expected) => {
    const { calls } = await index(deepBeside(files), false, true);
    expect(calls.map((call) => call.slice(call.indexOf(" > ") + 3))).toEqual(expected);
  });

  test("beside such a file, a call that cannot mean what it declares keeps its answer: arguments its types cannot take, a nearer declaration, an import of the name", async () => {
    const { calls } = await index(
      deepBeside({
        ...inP("User", "import java.util.*;", ...RUNS, "  static void set(Integer i) {}", "  static void set(List l) {}", "  void a() { set(3); put(one()); new ArrayList<String>().size(); }", "  void b() { var x = one(); put(x); }"),
        "q/Far.java": lines("package q;", "import java.util.Set;", "class Far {", "  static class Record { void tally() {} }", "  int a(Set<String> l) { new Record().tally(); return l.size(); }", "}"),
      }),
      true,
    );
    expect(calls.map((call) => call.slice(call.indexOf(" > ") + 3))).toEqual(["set: User.set:9", "put: User.put:6", "one: User.one:8", "ArrayList: external", "size: external", "one: User.one:8", "put: User.put:6", "Record: Far.Record:4", "tally: Far.Record.tally:4", "size: external"]);
  });

  test("one that declares a class of another source root too leaves a call from its own root unresolved", async () => {
    const pack = (body: string) => lines("package p;", `public class Pack { public static int tie() { return ${body}; } }`);
    const use = lines("package p;", "class Use { int use() { return Pack.tie(); } }");
    const { calls } = await index({ "main/p/Pack.java": pack(`${"(".repeat(1100)}1${")".repeat(1100)}`), "main/p/Use.java": use, "test/p/Pack.java": pack("2"), "test/p/Use2.java": use.replace("Use", "Use2") });
    expect(calls).toEqual(["main/p/Use.java Use.use > tie: unresolved", "test/p/Use2.java Use2.use > tie: Pack.tie"]);
  });

  test("a file too large to parse is left out the same way", async () => {
    const large = lines("package p;", "public class List {", "  public static List of() { return null; }", `  // ${"x".repeat(1_000_000)}`, "}");
    const { calls } = await index({ "p/List.java": large, ...inP("User", "import java.util.*;", "  Object a() { return List.of(); }") });
    expect(calls).toEqual(["p/User.java User.a > of: unresolved"]);
  });

  test("a constant declared `var`, which no field may be, keeps its value where javac fails at its file", async () => {
    smallStack();
    const big = lines("class Big {", "  public static final var WIDE = 1 << 16;", `  static int sound() { return ${DEEP}; }`, "}");
    const use = lines("class Use {", "  static void f(byte x) {}", "  static void f(int x) {}", "  void at(boolean c, byte b) { f(c ? b : Big.WIDE); }", "}");
    const { calls } = await index({ "Big.java": big, "Use.java": use }, true);
    expect(calls.filter((call) => call.startsWith("Use.java"))).toEqual(["Use.java Use.at > f: Use.f:3"]);
  });

  test("a file's own syntax error beside a body that is left out is no new one", async () => {
    smallStack();
    const dock = lines("class Dock {", "  int tide() { return 2; }", `  static Object sound = ${DEEP}`, "  int depth() { return 3; }", "}");
    const { calls, note } = await index({ "Boat.java": HARBOR["Boat.java"], "Dock.java": dock });
    expect(note).toStartWith(HEAD);
    expect(calls.filter((call) => call.startsWith("Boat.java"))).toEqual(WHOLE.filter((call) => call.startsWith("Boat.java")));
  });

  test("one that declares a healthy file's class costs that file nothing", async () => {
    const node = lines("class Node {", "  static int tie() { return knot(); }", "  static int knot() { return 1; }", "}");
    const use = lines("class Use {", "  int use() { return Node.tie(); }", "}");
    const { calls } = await index({ "Node.java": node, "Use.java": use, "t/Node.java": lines("class Node {", `  int deep() { return ${"(".repeat(1100)}1${")".repeat(1100)}; }`, "}") });
    expect(calls).toEqual(["Node.java Node.tie > knot: Node.knot", "Use.java Use.use > tie: Node.tie"]);
  });

  test("a file javac cannot parse leaves Java to name-based resolution, and the note names the file", async () => {
    // Small enough that javac overflows as it parses, however fast its own code runs by then.
    smallStack("300k");
    const { calls, note } = await index(beside(980));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => !call.endsWith(" name-based"))).toEqual([]);
    expect(note).toBe("java: javac failed (the javac adapter failed: javac cannot read p/Fn.java: StackOverflowError), so name-based resolution");
  });

  test.each([
    ["a chain of int constants", chained("Tide", "int", "1")],
    ["a chain of String constants", chained("Tide", "String", '"ebb"')],
    ["an int constant whose value is a deep chain of calls", [`  static final int T0 = ${DEEP};`]],
    ["a String constant whose value is a deep chain of calls", [`  static final String T0 = "" + ${DEEP};`]],
  ])("so does %s too deep for javac, since a constant's value is never left out", async (_, members) => {
    if (members.length === 1) smallStack();
    const { calls, note } = await index({ ...HARBOR, "Tide.java": lines("class Tide {", ...members, "}") });
    expect(calls).toContain("Boat.java Boat.sail > row: Boat.row name-based");
    expect(calls.filter((call) => !call.endsWith(" name-based"))).toEqual([]);
    expect(note).toBe("java: javac failed (the javac adapter failed: javac cannot read Tide.java: StackOverflowError), so name-based resolution");
  });

  test.skipIf(process.platform === "win32")("so does one whose text without its bodies has a syntax error the file does not have", async () => {
    patched("static String withoutBodies(CompilationUnitTree cu, SourcePositions sp) throws IOException {", 'if (cu != null) return cu.getSourceFile().getCharContent(true).toString().replace("tide() {", "tide( {");', "-Xss400k");
    const dock = lines("class Dock {", "  int depth() { return tide(); }", `  int tide() { return ${DEEP}; }`, "}");
    const { calls, note } = await index({ ...HARBOR, "Dock.java": dock });
    expect(calls).toContain("Boat.java Boat.sail > row: Boat.row name-based");
    expect(calls.filter((call) => !call.endsWith(" name-based"))).toEqual([]);
    expect(note).toMatch(/^java: javac failed \(the javac adapter failed: javac cannot read Dock\.java: a syntax error without its bodies, at 3:\d+: .+\), so name-based resolution$/);
  });

  test.each([
    ["in a body", "  int torn() { int y = ; return 1; }"],
    ["in a declaration", "  int torn( { return 1; }"],
  ])("a syntax error of the file's own %s sends Java nowhere: javac answers the other files, also when it fails at that file", async (_, torn) => {
    smallStack();
    for (const value of ["2", DEEP]) {
      const dock = lines("class Dock {", "  int depth() { return tide(); }", `  int tide() { return ${value}; }`, torn, "}");
      const { calls } = await index({ ...HARBOR, "Dock.java": dock });
      expect(calls.filter((call) => !call.startsWith("Dock.java"))).toEqual(WHOLE.filter((call) => !call.startsWith("Dock.java")));
    }
  });

  test.skipIf(process.platform === "win32")("an error at one call costs that call, and one in the search for may edges costs those", async () => {
    patched("String invocation(TreePath path, MethodInvocationTree t, String callee, boolean staticImportFailed) {", 'if (t.toString().startsWith("Math")) throw new IllegalArgumentException("adrift");');
    const one = await index(HARBOR);
    expect(one.calls).toEqual(WHOLE.map((call) => (call.includes("max") ? "Pier.java Pier.depth > max: unresolved (tool-error)" : call)));
    expect(one.may).toEqual(MAY);
    expect(one.note).toBe(`${HEAD}1 call in 1 file got no answer and is stored unresolved, such as \`max\` at Pier.java:2 (IllegalArgumentException: adrift)`);

    patched("String mayList(TreePath path, MethodInvocationTree t, String callee) {", 'if (t.toString().contains("depth")) throw new IllegalArgumentException("adrift");');
    const two = await index(HARBOR);
    expect(two.calls).toEqual(WHOLE);
    expect(two.may).toEqual([]);
    expect(two.note).toBe(`${HEAD}1 place could not be read for may edges, such as Boat.java:2 (IllegalArgumentException: adrift)`);
  });

  test.skipIf(process.platform === "win32")("an adapter that ends midway keeps the files it had answered", async () => {
    standIn(...CUT(`"${JAVA}" "$@"`));
    const { calls, note } = await index(HARBOR);
    expect(calls).toEqual([
      ...WHOLE.slice(0, 3), //
      "Dock.java Dock.depth > tide: unresolved (tool-error)",
      "Pier.java Pier.depth > max: unresolved (tool-error)",
      "Pier.java Pier.depth > tide: unresolved (tool-error)",
    ]);
    expect(note).toMatch(/^java: javac: it ended before it had answered every file, and the rest keep their type-based answers: 3 calls in 2 files got no answer and are stored unresolved, such as `tide` at Dock\.java:2 \(/);
  });

  test("an error that leaves no file answered leaves Java to name-based resolution, and the note gives javac's error", async () => {
    smallStack();
    const { calls, note } = await index({ "Cave.java": lines("class Cave {", "  int dig() { return deep(); }", `  int deep() { return ${DEEP}; }`, "}") });
    expect(calls).toContain("Cave.java Cave.dig > deep: Cave.deep name-based");
    expect(note).toBe("java: javac failed (the javac adapter failed: StackOverflowError), so name-based resolution");
  });
});
