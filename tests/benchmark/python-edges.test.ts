// Python's edges judged against a type checker (trustmybot/tmb#399), on a small fixture: the
// ground truth's edges are pyright's declarations for each call, where pyright gives one, that are a
// node by "Node labels"; a call it gives no answer for is counted and not judged; and an edge is
// right when it names a declaration pyright gives for that name (CODE_GRAPH.md, Benchmark). Type-based resolution's
// edges are pyright's, so a second judge that is not pyright, Jedi (trustmybot/tmb#427), judges
// them by the same rule. Every expectation is written from those rules, by hand.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, openGraphDb } from "../../src/database/db.ts";
import { resolveCommit } from "../../src/git-source.ts";
import { installPinnedTools, JEDI } from "../lib/pinned-tools.ts";
import { agreedBySameVariable, CALLED_VALUE, type CheckerAnswer, CONSTRUCTION_RUNS, checkerAnswers, DECORATOR_WRAPPER, ENCLOSING_DEF, graphLinks, JUDGED_BY, judgeEdge, type JudgedResolution, EDGE_CAUSES, measurePython, pythonGroundTruth, groundTruthEdges, type RuntimeNode } from "./python.ts";
import { judgeCannotRun, judgeDeclarations, NOT_WRITTEN } from "./python_judge.ts";
import type { RuntimeFile } from "./python_runtime.ts";
import { isRatio, runtimeEdgeRecall } from "./score.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const BREW = [
  "class Kettle:", // 1
  "    def boil(self):", // 2
  "        return self.pour()", // 3: a method on the object itself
  "    def pour(self):", // 4
  "        return steep(1)", // 5
  "", // 6
  "def steep(n):", // 7
  "    return n", // 8
  "", // 9
  "brewer = steep", // 10: a global variable that holds a function
  "", // 11
  "def serve(fn, k: Kettle):", // 12
  "    pot = Kettle()", // 13: a construction resolves to the class
  "    pot.boil()", // 14
  "    def stir():", // 15: a function inside a function is a function, a node by Node labels
  "        return 0", // 16
  "    stir()", // 17
  "    len([])", // 18: a built-in, outside the repo
  "    missing_name()", // 19: declared nowhere, so no answer
  "    fn()", // 20: a parameter, which is no node
  "    brewer(2)", // 21: resolves to the variable
  "    k.pour()", // 22
  "    (lambda: 1)()", // 23: a callee that is no name, so no place to ask
  "",
].join("\n");

const CUP = [
  "from brew import steep as infuse, Kettle", // 1
  "", // 2
  "def sip():", // 3
  "    infuse(3)", // 4: a name imported under a new name
  "    Kettle().boil()", // 5
  "",
].join("\n");

// Calls the judge must answer on proof alone: what the code declares or assigns, never a guess.
const MILL = [
  "class Wheel:", // 1
  "    def turn(self):", // 2
  "        return 1", // 3
  "", // 4
  "class Waterwheel(Wheel):", // 5
  "    def __init__(self, depth):", // 6
  "        self.depth = depth", // 7
  "", // 8
  "def grind(w):", // 9
  "    return w.turn()", // 10: a parameter with no type: no answer, though its one caller passes a Waterwheel
  "", // 11
  "def run():", // 12
  "    ww = Waterwheel(3)", // 13: a construction resolves to the class; type-based resolution adds its __init__ beside it
  "    ww.turn()", // 14: an inherited method resolves to the base's
  "    grind(ww)", // 15
  "    hopper = []", // 16
  "    hopper.append(Wheel())", // 17: `append` is outside the repo
  "    hopper[0].turn()", // 18: an item of a list whose items no annotation gives: no answer
  "",
].join("\n");

// A class method of an enum: Jedi names, for `Tint.parse`, a place in the built-ins whose text there is
// another name. That place declares no `parse`, so it is no answer.
const DYE = [
  "from enum import Enum", // 1
  "", // 2
  "class Tint(Enum):", // 3
  '    RED = "red"', // 4
  "", // 5
  "    @classmethod", // 6
  '    def parse(cls, word: str) -> "Tint":', // 7
  "        return cls(word)", // 8
  "", // 9
  "def paint():", // 10
  '    return Tint.parse("red")', // 11
  "",
].join("\n");

// Names bound twice. Python binds a name at each assignment, `def` or `class`, and all the bindings of
// a name in one scope are the one variable (the language reference, "Naming and binding"), so each
// binding is a declaration of it. Jedi names only the binding that reaches the call; pyright, the
// binding a node is. A binding of the same name in another scope is another variable: a class's own
// `glaze` is not the file's, and a method's `glaze` is the file's, since a class body is no scope of
// its methods' names.
const KILN = [
  "class Kiln:", // 1
  "    def fire(self):", // 2
  "        return self.heat(1)", // 3: Jedi names line 6, which binds the method again
  "    def heat(n):", // 4
  "        return n", // 5
  "    heat = staticmethod(heat)", // 6: `staticmethod` is outside the repo
  "", // 7
  "glaze = None", // 8: a global variable
  "", // 9
  "def load():", // 10
  "    global glaze", // 11
  "    glaze = Kiln", // 12: binds the file's `glaze` again, from inside a function
  "", // 13
  "def fire_all():", // 14
  "    glaze()", // 15
  "", // 16
  "class Hearth:", // 17
  "    glaze = lambda: Kiln()", // 18: the class's own `glaze`, a function by Node labels
  "    def burn(self):", // 19
  "        return glaze()", // 20: the file's `glaze`, not the class's
  "",
].join("\n");

const FILES = new Map([
  ["brew.py", BREW],
  ["cup.py", CUP],
  ["mill.py", MILL],
  ["dye.py", DYE],
  ["kiln.py", KILN],
]);
/** The files whose ground truth edges every tool that resolves on proof gives alike. */
const ALIKE = new Set(["brew.py", "cup.py", "mill.py", "kiln.py"]);

const hasPython = spawnSync("python3", ["-I", "-c", "pass"]).status === 0;
/** Why the second judge cannot run here, or null: Jedi needs a newer Python than the ground truth does. */
const judgeMissing = hasPython ? judgeCannotRun() : "no python3 on PATH";

/** The ground truth edges of the fixture, by the page's rules: the same for any tool that resolves on proof. */
const FIXTURE_EDGES = [
  "brew.py:3 pour -> brew.py:4",
  "brew.py:5 steep -> brew.py:7",
  "brew.py:13 Kettle -> brew.py:1",
  "brew.py:14 boil -> brew.py:2",
  "brew.py:17 stir -> brew.py:15",
  "brew.py:21 brewer -> brew.py:10",
  "brew.py:22 pour -> brew.py:4",
  "cup.py:4 infuse/steep -> brew.py:7",
  "cup.py:5 Kettle -> brew.py:1",
  "cup.py:5 boil -> brew.py:2",
  "kiln.py:3 heat -> kiln.py:4",
  "kiln.py:15 glaze -> kiln.py:8",
  "kiln.py:18 Kiln -> kiln.py:1",
  "kiln.py:20 glaze -> kiln.py:8",
  "mill.py:13 Waterwheel -> mill.py:5",
  "mill.py:14 turn -> mill.py:2",
  "mill.py:15 grind -> mill.py:9",
  "mill.py:17 Wheel -> mill.py:1",
].sort();
// `missing_name()`, `w.turn()` and `hopper[0].turn()` have no answer; `len([])` and
// `hopper.append()` and `staticmethod(heat)` are outside; `fn()` is a parameter.
const FIXTURE_COUNTS = { sites: 25, misplaced: 0, noAnswer: 3, outside: 3, noNode: 1 };

// The ground truth and type-based resolution load pyright from code-graph's tools folder; the setup installs code-graph's pinned copy.
beforeAll(installPinnedTools);

let repo: string;
let commit: string;
beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pyedges-")));
  for (const [file, text] of FILES) writeFileSync(path.join(repo, file), text);
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  commit = resolveCommit(repo, "HEAD")!;
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

/** Each ground truth edge as `file:line names -> file:line`, sorted. */
const edgeLines = (calls: ReturnType<typeof groundTruthEdges>["calls"]) => calls.map((c) => `${c.file}:${c.line} ${c.names.join("/")} -> ${c.decls.map((d) => `${d.file}:${d.spans.map((s) => s.start).join(",")}`).join(" ")}`).sort();

/** The offset where `name` is written on a line of a file, its `nth` time on that line. */
function offsetOf(text: string, line: number, name: string, nth = 0): number {
  const lines = text.split("\n");
  let at = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  let col = -1;
  for (let i = 0; i <= nth; i++) col = lines[line - 1]!.indexOf(name, col + 1);
  return at + col;
}

describe("pyright as Python's ground truth for edges", () => {
  if (!hasPython) {
    console.warn("skipped: Python's edge ground truth: no python3 on PATH");
    test.skip("Python's edge ground truth (skipped: no python3 on PATH)", () => {});
    return;
  }

  const answered = async () => {
    const ref = pythonGroundTruth(FILES);
    const answers = await checkerAnswers(repo, commit, FILES, ref, []);
    return { ref, answers };
  };

  test("a call's ground truth edge is each declaration pyright gives that is a node; a call it gives none for is counted, not judged", async () => {
    const { ref, answers } = await answered();
    const edges = groundTruthEdges(ref, answers, ALIKE);
    expect(edgeLines(edges.calls)).toEqual(FIXTURE_EDGES);
    expect(edges.counts).toEqual(FIXTURE_COUNTS);
  });

  test("each ground truth edge names the kind of code its call is", async () => {
    const { ref, answers } = await answered();
    const causes = new Map(groundTruthEdges(ref, answers, ALIKE).calls.map((c) => [`${c.file}:${c.line} ${c.names[0]}`, c.cause]));
    expect(causes.get("brew.py:3 pour")).toBe(EDGE_CAUSES.self);
    expect(causes.get("brew.py:5 steep")).toBe(EDGE_CAUSES.direct);
    expect(causes.get("brew.py:13 Kettle")).toBe(EDGE_CAUSES.construct);
    expect(causes.get("brew.py:14 boil")).toBe(EDGE_CAUSES.attribute);
    expect(causes.get("brew.py:21 brewer")).toBe(EDGE_CAUSES.data);
    expect(causes.get("cup.py:5 boil")).toBe(EDGE_CAUSES.chain);
  });

  test("an edge is right when it names a declaration pyright gives, wrong when it names another or one outside, and not judged when pyright gives none", async () => {
    const ref = pythonGroundTruth(FILES);
    const asked = [
      { file: "brew.py", pos: offsetOf(BREW, 14, "boil") },
      { file: "brew.py", pos: offsetOf(BREW, 18, "len") },
      { file: "brew.py", pos: offsetOf(BREW, 19, "missing_name") },
      { file: "cup.py", pos: offsetOf(CUP, 4, "infuse") },
      { file: "brew.py", pos: offsetOf(BREW, 21, "brewer") },
    ];
    const answers = await checkerAnswers(repo, commit, FILES, ref, asked);
    const nodes = new Map([
      [
        "brew.py",
        [
          { name: "Kettle", start: 1, end: 5 },
          { name: "boil", start: 2, end: 3 },
          { name: "pour", start: 4, end: 5 },
          { name: "steep", start: 7, end: 8 },
          { name: "brewer", start: 10, end: 10 },
          { name: "serve", start: 12, end: 23 },
        ],
      ],
    ]);
    const edge = (at: (typeof asked)[number], dstName: string, start: number, end: number) => ({ file: at.file, pos: at.pos, dst: "brew.py", dstName, start, end });
    expect(judgeEdge(edge(asked[0]!, "boil", 2, 3), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[0]!, "pour", 4, 5), answers, nodes)).toBe("wrong");
    // The type around the method holds its line, and is not the method.
    expect(judgeEdge(edge(asked[0]!, "Kettle", 1, 5), answers, nodes)).toBe("wrong");
    expect(judgeEdge(edge(asked[1]!, "steep", 7, 8), answers, nodes)).toBe("wrong");
    expect(judgeEdge(edge(asked[2]!, "steep", 7, 8), answers, nodes)).toBe("not judged");
    expect(judgeEdge(edge(asked[3]!, "steep", 7, 8), answers, nodes)).toBe("right");
    // A call through a global variable resolves to the variable, not to the function it holds.
    expect(judgeEdge(edge(asked[4]!, "brewer", 10, 10), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[4]!, "steep", 7, 8), answers, nodes)).toBe("wrong");
  });

  test("both resolutions make no wrong edge on the fixture, and edge precision and edge recall are scored", async () => {
    if (judgeMissing !== null) console.warn(`type-based resolution not measured: ${judgeMissing}`);
    for (const strategy of judgeMissing === null ? (["nameBased", "typeBased"] as const) : (["nameBased"] as const)) {
      const { scores, detail } = await measurePython(repo, commit, strategy);
      expect(isRatio(scores.edgePrecision)).toBe(true);
      expect(isRatio(scores.edgeRecall)).toBe(true);
      if (isRatio(scores.edgePrecision)) expect(scores.edgePrecision.n).toBe(scores.edgePrecision.of);
      // dye.py adds one ground truth edge, `Tint.parse` to the class method.
      if (isRatio(scores.edgeRecall)) expect(scores.edgeRecall.of).toBe(FIXTURE_EDGES.length + 1);
      expect(detail.some((d) => d.includes(`${FIXTURE_COUNTS.noAnswer} no answer`))).toBe(true);
    }
  });
});

describe("Jedi as the second judge of Python's edges", () => {
  if (judgeMissing !== null) {
    console.warn(`skipped: Python's second judge: ${judgeMissing}`);
    test.skip(`Python's second judge (skipped: ${judgeMissing})`, () => {});
    return;
  }

  test("Jedi gives the fixture's ground truth edges by the same rule, and no answer where only a guess would give one", async () => {
    const ref = pythonGroundTruth(FILES);
    const answers = await checkerAnswers(repo, commit, FILES, ref, [], { tool: judgeDeclarations });
    const edges = groundTruthEdges(ref, answers, ALIKE);
    expect(edgeLines(edges.calls)).toEqual(FIXTURE_EDGES);
    expect(edges.counts).toEqual(FIXTURE_COUNTS);
  });

  test("an edge is right when it names a declaration Jedi gives, wrong when it names another, and not judged when Jedi gives none", async () => {
    const ref = pythonGroundTruth(FILES);
    const asked = [
      { file: "mill.py", pos: offsetOf(MILL, 13, "Waterwheel") },
      { file: "mill.py", pos: offsetOf(MILL, 14, "turn") },
      { file: "mill.py", pos: offsetOf(MILL, 10, "turn") },
      { file: "mill.py", pos: offsetOf(MILL, 17, "append") },
    ];
    const answers = await checkerAnswers(repo, commit, FILES, ref, asked, { tool: judgeDeclarations, sites: false });
    const nodes = new Map([
      [
        "mill.py",
        [
          { name: "Wheel", start: 1, end: 3 },
          { name: "turn", start: 2, end: 3 },
          { name: "Waterwheel", start: 5, end: 7 },
          { name: "__init__", start: 6, end: 7 },
          { name: "grind", start: 9, end: 10 },
          { name: "run", start: 12, end: 18 },
        ],
      ],
    ]);
    const edge = (at: (typeof asked)[number], dstName: string, start: number, end: number) => ({ file: at.file, pos: at.pos, dst: "mill.py", dstName, start, end });
    // A construction resolves to the class; its __init__ is another node.
    expect(judgeEdge(edge(asked[0]!, "Waterwheel", 5, 7), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[0]!, "__init__", 6, 7), answers, nodes)).toBe("wrong");
    // An inherited method is the base's.
    expect(judgeEdge(edge(asked[1]!, "turn", 2, 3), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[1]!, "Waterwheel", 5, 7), answers, nodes)).toBe("wrong");
    // A parameter with no type: Jedi does not take its type from the calls, so it gives no answer.
    expect(judgeEdge(edge(asked[2]!, "turn", 2, 3), answers, nodes)).toBe("not judged");
    // Jedi places `append` outside the repo, so an edge of it to the repo is wrong.
    expect(judgeEdge(edge(asked[3]!, "grind", 9, 10), answers, nodes)).toBe("wrong");
  });

  test("a place Jedi names whose text is not the name declares nothing, so a call it gives only that for is not judged", async () => {
    const ref = pythonGroundTruth(FILES);
    const at = { file: "dye.py", pos: offsetOf(DYE, 11, "parse") };
    const nodes = new Map([
      [
        "dye.py",
        [
          { name: "Tint", start: 3, end: 8 },
          { name: "parse", start: 6, end: 8 },
          { name: "paint", start: 10, end: 11 },
        ],
      ],
    ]);
    const edge = { ...at, dst: "dye.py", dstName: "parse", start: 6, end: 8 };
    // pyright, the ground truth, declares the class method.
    expect(judgeEdge(edge, await checkerAnswers(repo, commit, FILES, ref, [at], { sites: false }), nodes)).toBe("right");
    const judged = await checkerAnswers(repo, commit, FILES, ref, [at], { tool: judgeDeclarations, sites: false });
    expect(judgeEdge(edge, judged, nodes)).toBe("not judged");
    // Counted apart from a place Jedi gives no answer for.
    expect(judged.get(`dye.py:${at.pos}`)).toEqual({ answered: false, notWritten: true });
  });

  test("each binding of a name in the same scope is a declaration Jedi gives, though it names only the binding that reaches the call; one in another scope is not", async () => {
    const ref = pythonGroundTruth(FILES);
    const asked = [
      { file: "kiln.py", pos: offsetOf(KILN, 3, "heat") },
      { file: "kiln.py", pos: offsetOf(KILN, 15, "glaze") },
      { file: "kiln.py", pos: offsetOf(KILN, 20, "glaze") },
    ];
    const answers = await checkerAnswers(repo, commit, FILES, ref, asked, { tool: judgeDeclarations, sites: false });
    const nodes = new Map([
      [
        "kiln.py",
        [
          { name: "Kiln", start: 1, end: 6 },
          { name: "fire", start: 2, end: 3 },
          { name: "heat", start: 4, end: 5 },
          { name: "glaze", start: 8, end: 8 },
          { name: "load", start: 10, end: 12 },
          { name: "fire_all", start: 14, end: 15 },
          { name: "Hearth", start: 17, end: 20 },
          { name: "glaze", start: 18, end: 18 },
          { name: "burn", start: 19, end: 20 },
        ],
      ],
    ]);
    const edge = (at: (typeof asked)[number], dstName: string, start: number, end: number) => ({ file: at.file, pos: at.pos, dst: "kiln.py", dstName, start, end });
    expect(judgeEdge(edge(asked[0]!, "heat", 4, 5), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[0]!, "fire", 2, 3), answers, nodes)).toBe("wrong");
    expect(judgeEdge(edge(asked[1]!, "glaze", 8, 8), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[1]!, "load", 10, 12), answers, nodes)).toBe("wrong");
    // Jedi names `heat = staticmethod(heat)`: the `def` above it, in the same class body, agrees only
    // as another binding of that variable, and is counted so.
    expect(agreedBySameVariable(edge(asked[0]!, "heat", 4, 5), answers, nodes)).toBe(true);
    // The boundary: the class's own `glaze` is the same name in another scope, so it never agrees.
    expect(judgeEdge(edge(asked[2]!, "glaze", 8, 8), answers, nodes)).toBe("right");
    expect(judgeEdge(edge(asked[2]!, "glaze", 18, 18), answers, nodes)).toBe("wrong");
    expect(judgeEdge(edge(asked[1]!, "glaze", 18, 18), answers, nodes)).toBe("wrong");
  });

  test("type-based resolution's edge precision is judged by Jedi, not by pyright, which made them", async () => {
    const { scores, detail, groundTruth } = await measurePython(repo, commit, "typeBased");
    expect(isRatio(scores.edgePrecision) && scores.edgePrecision.note).toBe(JUDGED_BY);
    // Type-based resolution resolves each of the fixture's ground truth edges, `stir()` too: a function inside a function
    // is a node (CODE_GRAPH.md, Node labels). It resolves `Tint.parse` in dye.py too, which Jedi
    // does not judge. Jedi answers for every other edge. `brewer(2)` also reaches `steep`, the function
    // the module-level variable holds, a further target the references cannot judge: a called value.
    // `Waterwheel(3)` also reaches `Waterwheel.__init__`, what the construction runs, which the references cannot judge either.
    const typeBasedEdges = FIXTURE_EDGES.length;
    if (isRatio(scores.edgePrecision)) expect(scores.edgePrecision).toMatchObject({ n: typeBasedEdges, of: typeBasedEdges });
    expect(
      detail.some(
        (d) =>
          d.startsWith(`edge precision, by Jedi ${JEDI.version}: ${typeBasedEdges + 3} edges, ${typeBasedEdges} right, 0 wrong, 0 not judged (Jedi ${JEDI.version} gives no answer), 1 not judged (Jedi ${JEDI.version}'s answer is ${NOT_WRITTEN}), such as dye.py:11 \`parse\``) &&
          d.includes(`, 1 ${CALLED_VALUE}, such as brew.py:21 \`brewer\``) &&
          d.includes(`, 1 ${CONSTRUCTION_RUNS}, such as mill.py:13 \`Waterwheel\``),
      ),
    ).toBe(true);
    // The edges right only by another binding of the same variable are shown apart: kiln.py's `heat`.
    expect(detail.some((d) => d.startsWith("edge precision, agreed by same variable: ") && d.includes("kiln.py:3 `heat`"))).toBe(true);
    expect(groundTruth).toContain("Jedi");
  });
});

// A tool that answers a call with a node of another name, such as the function around the call, gives
// no declaration for that name (CODE_GRAPH.md, Benchmark: a true positive "names a declaration the
// compiler gives for that name", trustmybot/tmb#434). A construction answered with the class, or its
// `__init__` or `__new__`, is one.
const DISH = [
  "class Ladle:", // 1
  "    def __init__(self):", // 2
  "        pass", // 3
  "class Spoon:", // 4
  "    def __new__(cls):", // 5
  "        return object.__new__(cls)", // 6: the stand-in gives no answer here
  "class Fork:", // 7
  "    pass", // 8
  "def stir():", // 9
  "    return 1", // 10
  "def serve():", // 11
  "    stir()", // 12: answered with `stir`
  "    Ladle()", // 13: answered with Ladle's `__init__`
  "    Spoon()", // 14: answered with Spoon's `__new__`
  "    Fork()", // 15: answered with the class
  "    stir()", // 16: answered with `serve`, the function around the call
  "    Ladle()", // 17: answered with Spoon's `__new__`, another class's
  "",
].join("\n");

describe("a tool's answer that is a node of another name than the one called", () => {
  if (!hasPython) {
    console.warn("skipped: Python's name check of answers: no python3 on PATH");
    test.skip("Python's name check of answers (skipped: no python3 on PATH)", () => {});
    return;
  }

  const files = new Map([["dish.py", DISH]]);
  let dishRepo: string;
  let dishCommit: string;
  beforeAll(() => {
    dishRepo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pyname-")));
    writeFileSync(path.join(dishRepo, "dish.py"), DISH);
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dishRepo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    dishCommit = resolveCommit(dishRepo, "HEAD")!;
  });
  afterAll(() => {
    rmSync(dishRepo, { recursive: true, force: true });
  });

  /** The declaration of `name` where its `def` or `class` writes it, on a line from 1. */
  const declared = (line: number, name: string) => {
    const character = DISH.split("\n")[line - 1]!.indexOf(name);
    return { file: path.join(dishRepo, "dish.py"), start: { line: line - 1, character }, end: { line: line - 1, character: character + name.length } };
  };
  /** A stand-in tool: for each line of a call, from 1, the declaration it answers with; no answer elsewhere. */
  const standIn = async (_root: string, _files: ReadonlyMap<string, string>, asked: readonly { file: string; at: { line: number; character: number } }[]) => {
    const said: Record<number, ReturnType<typeof declared>> = {
      12: declared(9, "stir"),
      13: declared(2, "__init__"),
      14: declared(5, "__new__"),
      15: declared(7, "Fork"),
      16: declared(11, "serve"),
      17: declared(5, "__new__"),
    };
    return asked.map((a) => {
      const d = said[a.at.line + 1];
      return d === undefined ? null : [d];
    });
  };

  test("is counted apart, not among the answer's nodes, and gives no ground truth edge; a right name and a construction still count", async () => {
    const ref = pythonGroundTruth(files);
    const answers = await checkerAnswers(dishRepo, dishCommit, files, ref, [], { tool: standIn });
    expect(answers.get(`dish.py:${offsetOf(DISH, 16, "stir")}`)).toMatchObject({ answered: true, nodes: [], nameMismatch: 1, outside: 0, inRepo: 1 });
    // Spoon's `__new__` is no constructor of Ladle.
    expect(answers.get(`dish.py:${offsetOf(DISH, 17, "Ladle")}`)).toMatchObject({ answered: true, nodes: [], nameMismatch: 1, outside: 0, inRepo: 1 });
    expect(answers.get(`dish.py:${offsetOf(DISH, 12, "stir")}`)).toMatchObject({ answered: true, nodes: [{ name: "stir", line: 9 }], nameMismatch: 0 });
    const edges = groundTruthEdges(ref, answers, new Set(["dish.py"]));
    expect(edgeLines(edges.calls)).toEqual(["dish.py:12 stir -> dish.py:9", "dish.py:13 Ladle -> dish.py:2", "dish.py:14 Spoon -> dish.py:5", "dish.py:15 Fork -> dish.py:7"]);
    expect(edges.counts).toEqual({ sites: 7, misplaced: 0, noAnswer: 1, outside: 0, noNode: 0 });
    expect(edges.nameMismatch).toBe(2);
  });

  test("makes no graph edge to the node of another name right", async () => {
    const ref = pythonGroundTruth(files);
    const answers = await checkerAnswers(dishRepo, dishCommit, files, ref, [], { tool: standIn });
    const nodes = new Map([
      [
        "dish.py",
        [
          { name: "stir", start: 9, end: 10 },
          { name: "serve", start: 11, end: 17 },
        ],
      ],
    ]);
    const at = offsetOf(DISH, 16, "stir");
    expect(judgeEdge({ file: "dish.py", pos: at, dst: "dish.py", dstName: "serve", start: 11, end: 17 }, answers, nodes)).toBe("wrong");
    expect(judgeEdge({ file: "dish.py", pos: at, dst: "dish.py", dstName: "stir", start: 9, end: 10 }, answers, nodes)).toBe("wrong");
  });

  test("a place asked only through `extra` is checked when it gives the name, and keeps every node otherwise", async () => {
    const ref = pythonGroundTruth(files);
    const pos = offsetOf(DISH, 16, "stir");
    const unnamed = await checkerAnswers(dishRepo, dishCommit, files, ref, [{ file: "dish.py", pos }], { tool: standIn, sites: false });
    expect(unnamed.get(`dish.py:${pos}`)).toMatchObject({ answered: true, nodes: [{ name: "serve", line: 11 }], nameMismatch: 0 });
    const named = await checkerAnswers(dishRepo, dishCommit, files, ref, [{ file: "dish.py", pos, names: ["stir"] }], { tool: standIn, sites: false });
    expect(named.get(`dish.py:${pos}`)).toMatchObject({ answered: true, nodes: [], nameMismatch: 1, outside: 0, inRepo: 1 });
  });
});

// A call of a value: the callee is a variable that holds a function. Type-based resolution resolves it
// by the variable's bindings and type (CODE_GRAPH.md, "A called value resolves by its type"); pyright
// and Jedi, asked "go to definition", name the variable, which is no node. The references cannot
// tell such an edge right from wrong, so it is counted apart, in neither side of edge precision.
const POUR = [
  "def steep(n):", // 1
  "    return n", // 2
  "", // 3
  "def rinse():", // 4
  "    return 0", // 5
  "", // 6
  "def brew():", // 7
  "    infuse = steep", // 8: a local alias of a function, which is no node
  "    steep(2)", // 9: a direct call, which the references judge
  "    return infuse(1)", // 10: resolves to `steep` through the alias
  "",
].join("\n");

describe("an edge whose callee is a value the references name, not what it holds", () => {
  if (judgeMissing !== null) {
    console.warn(`skipped: Python's called values: ${judgeMissing}`);
    test.skip(`Python's called values (skipped: ${judgeMissing})`, () => {});
    return;
  }

  const files = new Map([["pour.py", POUR]]);
  let pourRepo: string;
  let pourCommit: string;
  beforeAll(() => {
    pourRepo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pyvalue-")));
    writeFileSync(path.join(pourRepo, "pour.py"), POUR);
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: pourRepo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    }
    pourCommit = resolveCommit(pourRepo, "HEAD")!;
  });
  afterAll(() => {
    rmSync(pourRepo, { recursive: true, force: true });
  });

  const nodes = new Map([
    [
      "pour.py",
      [
        { name: "steep", start: 1, end: 2 },
        { name: "rinse", start: 4, end: 5 },
        { name: "brew", start: 7, end: 10 },
      ],
    ],
  ]);
  const typeBased = (other?: ReadonlyMap<string, CheckerAnswer>): JudgedResolution => ({ resolution: "typeBased", other });
  const alias = () => ({ file: "pour.py", pos: offsetOf(POUR, 10, "infuse") });
  const direct = () => ({ file: "pour.py", pos: offsetOf(POUR, 9, "steep") });

  test("is counted as a called value, neither right nor wrong, when both Jedi and pyright name only the variable", async () => {
    const ref = pythonGroundTruth(files);
    const asked = [alias(), direct()];
    const jedi = await checkerAnswers(pourRepo, pourCommit, files, ref, asked, { tool: judgeDeclarations, sites: false });
    const pyright = await checkerAnswers(pourRepo, pourCommit, files, ref, asked, { sites: false });
    const toSteep = { ...alias(), dst: "pour.py", dstName: "steep", start: 1, end: 2 };
    expect(judgeEdge(toSteep, jedi, nodes, typeBased(pyright))).toBe(CALLED_VALUE);
    expect(judgeEdge(toSteep, pyright, nodes, typeBased())).toBe(CALLED_VALUE);
    // The references cannot tell one target from another: an edge to `rinse` is not judged either.
    expect(judgeEdge({ ...toSteep, dstName: "rinse", start: 4, end: 5 }, jedi, nodes, typeBased(pyright))).toBe(CALLED_VALUE);
    // A call the references name a node for is judged as before.
    expect(judgeEdge({ ...direct(), dst: "pour.py", dstName: "steep", start: 1, end: 2 }, jedi, nodes, typeBased(pyright))).toBe("right");
    expect(judgeEdge({ ...direct(), dst: "pour.py", dstName: "rinse", start: 4, end: 5 }, jedi, nodes, typeBased(pyright))).toBe("wrong");
  });

  test("stays wrong when a reference names a node or a place outside the repo, and right when it names the target", () => {
    const key = `pour.py:${alias().pos}`;
    const value: CheckerAnswer = { answered: true, nodes: [], nameMismatch: 0, outside: 0, inRepo: 1 };
    const answers = (a: CheckerAnswer) => new Map([[key, a]]);
    const toSteep = { ...alias(), dst: "pour.py", dstName: "steep", start: 1, end: 2 };
    const naming = (name: string, line: number): CheckerAnswer => ({ answered: true, nodes: [{ file: "pour.py", name, kind: "function", line }], nameMismatch: 0, outside: 0, inRepo: 1 });
    expect(judgeEdge(toSteep, answers(value), nodes, typeBased(answers(naming("rinse", 4))))).toBe("wrong");
    expect(judgeEdge(toSteep, answers(naming("rinse", 4)), nodes, typeBased(answers(value)))).toBe("wrong");
    expect(judgeEdge(toSteep, answers(naming("steep", 1)), nodes, typeBased(answers(value)))).toBe("right");
    expect(judgeEdge(toSteep, answers(value), nodes, typeBased(answers({ answered: true, nodes: [], nameMismatch: 0, outside: 1, inRepo: 0 })))).toBe("wrong");
    expect(judgeEdge(toSteep, answers({ ...value, outside: 1 }), nodes, typeBased())).toBe("wrong");
    // A node of another name than the one called is no variable: the edge stays wrong.
    expect(judgeEdge(toSteep, answers({ ...value, nameMismatch: 1 }), nodes, typeBased())).toBe("wrong");
    // A reference that gives no answer says nothing against the value.
    expect(judgeEdge(toSteep, answers(value), nodes, typeBased(answers({ answered: false })))).toBe(CALLED_VALUE);
  });

  test("is a called value only for type-based resolution: the same edge from name-based resolution stays wrong", async () => {
    const ref = pythonGroundTruth(files);
    const pyright = await checkerAnswers(pourRepo, pourCommit, files, ref, [alias()], { sites: false });
    const toSteep = { ...alias(), dst: "pour.py", dstName: "steep", start: 1, end: 2 };
    expect(judgeEdge(toSteep, pyright, nodes, typeBased())).toBe(CALLED_VALUE);
    // Name-based resolution has no rule that resolves a variable by what it holds: its edge on one is wrong.
    expect(judgeEdge(toSteep, pyright, nodes, { resolution: "nameBased" })).toBe("wrong");
    expect(judgeEdge(toSteep, pyright, nodes)).toBe("wrong");
  });

  test("type-based resolution's edge through the alias is printed as a called value and left out of edge precision", async () => {
    const { scores, detail } = await measurePython(pourRepo, pourCommit, "typeBased");
    // Two edges, `steep(2)` and `infuse(1)`, both to `steep`: one right, one a called value.
    expect(scores.edgePrecision).toMatchObject({ n: 1, of: 1 });
    expect(detail.some((d) => d.startsWith(`edge precision, by Jedi ${JEDI.version}: 2 edges, 1 right, 0 wrong, `) && d.includes(`, 1 ${CALLED_VALUE}, such as pour.py:10 \`infuse\``))).toBe(true);
    expect(detail.some((d) => d.startsWith("wrong edge: "))).toBe(false);
  });
});

// A call resolved to more than one node is stored as one row in the call's state, its own target,
// and one row per further target at the call's place with no state (CODE_GRAPH.md, "A decorator's calls").
const DECO = [
  "def deco(f):", // 1
  "    def w(*a):", // 2: the wrapper Python runs when `g()` is called
  "        return f(*a)", // 3
  "    return w", // 4
  "", // 5
  "@deco", // 6
  "def g():", // 7
  "    return 1", // 8
  "", // 9
  "def main():", // 10
  "    return g()", // 11: resolves to `g` and, through the decorator, to `w`
  "",
].join("\n");

describe("a call's extra target rows", () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-extra-targets-")));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("runtime edge recall counts a runtime edge whose callee is an extra target row of a resolved call, and no row of an unresolved call or of a reference that is no call", () => {
    const db = openGraphDb(dir, null);
    const symbol = db.prepare("INSERT INTO symbols (id, layer, path, kind, qualified_name, name, start_line, end_line, parent_id) VALUES (?, ?, 'deco.py', ?, ?, ?, ?, ?, ?)");
    symbol.run(1, BASE_LAYER, "file", "deco.py", "deco.py", 1, 12, null);
    symbol.run(2, BASE_LAYER, "function", "deco", "deco", 1, 4, 1);
    symbol.run(3, BASE_LAYER, "function", "deco.w", "w", 2, 3, 2);
    symbol.run(4, BASE_LAYER, "function", "g", "g", 6, 8, 1);
    symbol.run(5, BASE_LAYER, "function", "main", "main", 10, 11, 1);
    const edge = db.prepare("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, call_state, strategy) VALUES (?, ?, ?, ?, ?, 'exact', ?, ?, ?, 'type-based')");
    edge.run(BASE_LAYER, 5, 4, "g", "calls", 11, 120, "resolved");
    edge.run(BASE_LAYER, 5, 3, "g", "calls", 11, 120, null);
    // An unresolved call whose row names a node, and a reference that is no call, at another place.
    edge.run(BASE_LAYER, 5, 2, "deco", "calls", 11, 130, "unresolved");
    edge.run(BASE_LAYER, 5, 2, "deco", "calls", 11, 130, null);
    const node = (id: number, kind: string, qualified: string, start: number, end: number): RuntimeNode => ({ id, path: "deco.py", kind, name: qualified.slice(qualified.lastIndexOf(".") + 1), qualified, start, end, unnamed: false });
    const nodes = new Map([["deco.py", [node(1, "file", "deco.py", 1, 12), node(2, "function", "deco", 1, 4), node(3, "function", "deco.w", 2, 3), node(4, "function", "g", 6, 8), node(5, "function", "main", 10, 11)]]]);
    const links = graphLinks(db, nodes);
    expect(links).toContainEqual({ src: 5, line: 11, dst: 3 });
    expect(links).not.toContainEqual({ src: 5, line: 11, dst: 2 });
    // The tests ran `main` calling the wrapper `w` (the decorator's def is what Python enters) and `g` through it.
    expect(runtimeEdgeRecall([{ caller: 5, line: 11, callees: [3] }], links)).toMatchObject({ n: 1, of: 1 });
    expect(runtimeEdgeRecall([{ caller: 5, line: 11, callees: [4] }], links)).toMatchObject({ n: 1, of: 1 });
    expect(runtimeEdgeRecall([{ caller: 5, line: 11, callees: [2] }], links)).toMatchObject({ n: 0, of: 1 });
    db.close();
  });

  test("the edge-precision scorer counts a target the called-value rule added beside a module-level variable as a called value, never wrong", () => {
    const text = ["def attrs(x=None):", "    return x", "", "s = attrs", "", "def main():", "    return s(1)", ""].join("\n");
    const pos = offsetOf(text, 7, "s");
    const nodes = new Map([["mark.py", [{ name: "attrs", start: 1, end: 2 }, { name: "s", start: 4, end: 4 }, { name: "main", start: 6, end: 7 }]]]);
    const answers = new Map([[`mark.py:${pos}`, { answered: true, nodes: [{ file: "mark.py", name: "s", kind: "data", line: 4 }], nameMismatch: 0, outside: 0, inRepo: 1 } as CheckerAnswer]]);
    const own = { file: "mark.py", pos, dst: "mark.py", dstName: "s", start: 4, end: 4 };
    const added = { file: "mark.py", pos, dst: "mark.py", dstName: "attrs", start: 1, end: 2, calledValueAdded: true };
    expect(judgeEdge(own, answers, nodes, { resolution: "typeBased" })).toBe("right");
    expect(judgeEdge(added, answers, nodes, { resolution: "typeBased" })).toBe(CALLED_VALUE);
    // The same target not flagged as added is judged, and the references name `s`: wrong.
    expect(judgeEdge({ ...added, calledValueAdded: false }, answers, nodes, { resolution: "typeBased" })).toBe("wrong");
  });

  test("type-based resolution's edge to what a module-level variable holds is printed as a called value and left out of edge precision", async () => {
    if (judgeMissing !== null) {
      console.warn(`skipped: a called-value target measured: ${judgeMissing}`);
      return;
    }
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pymodvalue-")));
    try {
      writeFileSync(path.join(repo, "mark.py"), ["def attrs(x=None):", "    return x", "", "s = attrs", "", "def main():", "    return s(1)", ""].join("\n"));
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      }
      const { detail } = await measurePython(repo, resolveCommit(repo, "HEAD")!, "typeBased");
      expect(detail.some((d) => d.startsWith("edge precision, by ") && d.includes(`, 1 ${CALLED_VALUE}, such as mark.py:7 \`s\``))).toBe(true);
      expect(detail.some((d) => d.startsWith("wrong edge: "))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("type-based resolution makes no edge to the wrapper a decorator returns: a decorated def's call is judged, and the decorator beside it is not judged", async () => {
    if (judgeMissing !== null) {
      console.warn(`skipped: a decorated def's call measured: ${judgeMissing}`);
      return;
    }
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pydeco-")));
    try {
      writeFileSync(path.join(repo, "deco.py"), DECO);
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      }
      const { scores, detail } = await measurePython(repo, resolveCommit(repo, "HEAD")!, "typeBased");
      // Edges: `f(*a)` (a parameter, a called value or unresolved), `@deco` to `deco` and `g()` to `g`, each judged right, and
      // `g()` to `deco`, the named symbol around the wrapper `w` the call runs, not judged; none to the nested `w`.
      expect(scores.edgePrecision).toMatchObject({ n: 2, of: 2 });
      expect(detail.some((d) => d.startsWith("edge precision, by ") && d.includes(": 3 edges, 2 right, 0 wrong") && d.includes(`, 1 ${DECORATOR_WRAPPER}, such as deco.py:11 \`g\``))).toBe(true);
      expect(detail.some((d) => d.startsWith("wrong edge: "))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// A construction's added targets: `C()` keeps the class and gains the `__init__` that runs, and
// `C()(x)` reaches the `__call__` of the new instance. The references name the class at the call,
// never what it runs, so neither edge is judged by them; the runtime calls count both.
const BUILT = [
  "class Base:", // 1
  "    def __init__(self):", // 2
  "        self.n = 0", // 3
  "", // 4
  "", // 5
  "class Child(Base):", // 6
  "    pass", // 7
  "", // 8
  "", // 9
  "class Mark:", // 10
  "    def __call__(self, x):", // 11
  "        return x", // 12
  "", // 13
  "", // 14
  "def main():", // 15
  "    Child()", // 16: the class Child and, as a further target, Base.__init__
  "    return Mark()(2)", // 17: `Mark()` to the class alone (object's __init__ runs), the outer call to Mark.__call__
  "",
].join("\n");

describe("what a construction runs", () => {
  test("the edge-precision scorer counts an edge to what a construction runs as not judged, never wrong", () => {
    const pos = offsetOf(BUILT, 16, "Child");
    const nodes = new Map([["run.py", [{ name: "Base", start: 1, end: 3 }, { name: "__init__", start: 2, end: 3 }, { name: "Child", start: 6, end: 7 }, { name: "main", start: 15, end: 17 }]]]);
    const answers = new Map([[`run.py:${pos}`, { answered: true, nodes: [{ file: "run.py", name: "Child", kind: "class", line: 6 }], nameMismatch: 0, outside: 0, inRepo: 1 } as CheckerAnswer]]);
    const own = { file: "run.py", pos, dst: "run.py", dstName: "Child", start: 6, end: 7 };
    const init = { file: "run.py", pos, dst: "run.py", dstName: "__init__", start: 2, end: 3, constructionRuns: true };
    expect(judgeEdge(own, answers, nodes, { resolution: "typeBased" })).toBe("right");
    expect(judgeEdge(init, answers, nodes, { resolution: "typeBased" })).toBe(CONSTRUCTION_RUNS);
    // The same target not flagged is judged, and the references name the class: wrong.
    expect(judgeEdge({ ...init, constructionRuns: false }, answers, nodes, { resolution: "typeBased" })).toBe("wrong");
  });

  test("type-based resolution's __init__ beside the class and `C()(x)`'s __call__ are printed as not judged, left out of edge precision, and counted by runtime edge recall", async () => {
    if (judgeMissing !== null) {
      console.warn(`skipped: what a construction runs measured: ${judgeMissing}`);
      return;
    }
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pyconstruct-")));
    try {
      writeFileSync(path.join(repo, "run.py"), BUILT);
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      }
      const main: RuntimeFile["edges"][number]["caller"] = ["run.py", 15, "main"];
      // Each runtime edge names only what ran, with no class constructed, so only the added target can find it.
      const runtime: RuntimeFile = {
        version: 2,
        python: "3.12.0",
        command: [],
        tests: { passed: 1, failed: 0, errored: 0, skipped: 0 },
        faults: 0,
        errors: [],
        edges: [
          { caller: main, callee: ["run.py", 2, "Base.__init__"], line: 16, kind: "explicit", via: "construct", count: 1 },
          { caller: main, callee: ["run.py", 11, "Mark.__call__"], line: 17, kind: "explicit", via: "call", count: 1 },
        ],
      };
      const { scores, detail } = await measurePython(repo, resolveCommit(repo, "HEAD")!, "typeBased", runtime);
      // Edges: `Child()` to Child (right) and Base.__init__, `Mark()` to Mark (right), `Mark()(2)` to Mark.__call__.
      expect(scores.edgePrecision).toMatchObject({ n: 2, of: 2 });
      expect(detail.some((d) => d.startsWith("edge precision, by ") && d.includes(": 4 edges, 2 right, 0 wrong") && d.includes(`, 2 ${CONSTRUCTION_RUNS}, such as run.py:16 \`Child\`, run.py:17 \`Mark()\``))).toBe(true);
      expect(detail.some((d) => d.startsWith("wrong edge: "))).toBe(false);
      expect(scores.runtimeEdgeRecall).toMatchObject({ n: 2, of: 2 });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// A call proven to run a def nested in a function is a use of the named def around it
// (CODE_GRAPH.md, "Granularity"): the references name the nested def, written inside the target.
const MAKE = [
  "def make():", // 1
  "    def inner():", // 2: nested in `make`, so a call of it is a use of `make`
  "        return 1", // 3
  "    return inner", // 4
  "", // 5
  "def use():", // 6
  "    run = make()", // 7
  "    return run()", // 8: runs `inner`, so its edge ends at `make`
  "", // 9
  "def other():", // 10
  "    return 0", // 11
  "",
].join("\n");

describe("an edge to the named def around the def the references name", () => {
  const nodes = new Map([
    [
      "make.py",
      [
        { name: "make", start: 1, end: 4 },
        { name: "inner", start: 2, end: 3 },
        { name: "use", start: 6, end: 8 },
        { name: "other", start: 10, end: 11 },
      ],
    ],
  ]);
  const at = { file: "make.py", pos: offsetOf(MAKE, 8, "run") };
  const key = `make.py:${at.pos}`;
  const toMake = { ...at, dst: "make.py", dstName: "make", start: 1, end: 4, namedFunction: true };
  const naming = (name: string, line: number): Extract<CheckerAnswer, { answered: true }> => ({ answered: true, nodes: [{ file: "make.py", name, kind: "function", line }], nameMismatch: 0, outside: 0, inRepo: 1, places: [{ file: "make.py", line }] });
  const answers = (a: CheckerAnswer) => new Map([[key, a]]);
  const typeBased = (other?: ReadonlyMap<string, CheckerAnswer>): JudgedResolution => ({ resolution: "typeBased", other });

  test("is not judged, in its own class, when every declaration a reference gives is inside the target's lines", () => {
    expect(judgeEdge(toMake, answers(naming("inner", 2)), nodes, typeBased())).toBe(ENCLOSING_DEF);
    expect(judgeEdge(toMake, answers(naming("inner", 2)), nodes, typeBased(answers(naming("inner", 2))))).toBe(ENCLOSING_DEF);
    // A second reference that gives no answer says nothing against it.
    expect(judgeEdge(toMake, answers(naming("inner", 2)), nodes, typeBased(answers({ answered: false })))).toBe(ENCLOSING_DEF);
    // The nested def is a node of another name than the one called, `run`: counted apart, and still inside.
    expect(judgeEdge(toMake, answers({ answered: true, nodes: [], nameMismatch: 1, outside: 0, inRepo: 1, places: [{ file: "make.py", line: 2 }] }), nodes, typeBased())).toBe(ENCLOSING_DEF);
  });

  test("a truly wrong edge is still counted wrong", () => {
    // The target does not hold the def the references name.
    const toOther = { ...at, dst: "make.py", dstName: "other", start: 10, end: 11, namedFunction: true };
    expect(judgeEdge(toOther, answers(naming("inner", 2)), nodes, typeBased())).toBe("wrong");
    // A target that is not a named def of the function kinds, such as a def nested in another, is judged as before.
    expect(judgeEdge({ ...toMake, namedFunction: undefined }, answers(naming("inner", 2)), nodes, typeBased())).toBe("wrong");
    // A declaration in another file, outside the repo, or one place of two outside the target.
    expect(judgeEdge(toMake, answers({ ...naming("inner", 2), places: [{ file: "else.py", line: 2 }] }), nodes, typeBased())).toBe("wrong");
    expect(judgeEdge(toMake, answers({ ...naming("inner", 2), outside: 1 }), nodes, typeBased())).toBe("wrong");
    expect(judgeEdge(toMake, answers({ ...naming("inner", 2), inRepo: 2, places: [{ file: "make.py", line: 2 }, { file: "make.py", line: 10 }] }), nodes, typeBased())).toBe("wrong");
    // A reference naming the target's own def by another name, as the function around a call, names nothing nested in it.
    expect(judgeEdge(toMake, answers({ answered: true, nodes: [], nameMismatch: 1, outside: 0, inRepo: 1, places: [{ file: "make.py", line: 1 }] }), nodes, typeBased())).toBe("wrong");
    // A second reference that names another place speaks against it.
    expect(judgeEdge(toMake, answers(naming("inner", 2)), nodes, typeBased(answers(naming("other", 10))))).toBe("wrong");
    // Name-based resolution has no such rule: its edge stays wrong.
    expect(judgeEdge(toMake, answers(naming("inner", 2)), nodes, { resolution: "nameBased" })).toBe("wrong");
  });

  test("an edge the references agree with stays right", () => {
    expect(judgeEdge(toMake, answers(naming("make", 1)), nodes, typeBased())).toBe("right");
  });
  test.skipIf(judgeMissing !== null)("type-based resolution prints the class and gives each declaration's place", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pyenclosing-")));
    try {
      writeFileSync(path.join(repo, "make.py"), MAKE);
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      }
      const commit = resolveCommit(repo, "HEAD")!;
      // Each declaration in the repo a tool gives carries its place, which the class is decided from.
      const files = new Map([["make.py", MAKE]]);
      const pyright = await checkerAnswers(repo, commit, files, pythonGroundTruth(files), [{ file: "make.py", pos: offsetOf(MAKE, 7, "make") }], { sites: false });
      expect([...pyright.values()]).toEqual([expect.objectContaining({ answered: true, places: [{ file: "make.py", line: 1 }] })]);
      // Jedi names the variable `run` at line 8, a called value; no edge is counted wrong, and the class is printed.
      const { scores, detail } = await measurePython(repo, commit, "typeBased");
      expect(scores.edgePrecision).toMatchObject({ n: 1, of: 1 });
      expect(detail.some((d) => d.startsWith(`edge precision, by Jedi ${JEDI.version}: 2 edges, 1 right, 0 wrong, `) && d.includes(`, 0 ${ENCLOSING_DEF}`))).toBe(true);
      expect(detail.some((d) => d.startsWith("wrong edge: "))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// A call of a decorated def runs the wrapper its name holds, a def nested in the decorator, and
// type-based resolution adds the named symbol around it beside the def (CODE_GRAPH.md, "A decorator's
// calls"): the references name the decorated def.
const DECORATED = [
  "import functools", // 1
  "", // 2
  "", // 3
  "def logged(fn):", // 4
  "    @functools.wraps(fn)", // 5
  "    def wrapper(*a):", // 6: nested in `logged`, so the call of `work` ends at `logged` too
  "        return fn(*a)", // 7
  "", // 8
  "    return wrapper", // 9
  "", // 10
  "", // 11
  "@logged", // 12
  "def work():", // 13
  "    return 1", // 14
  "", // 15
  "", // 16
  "def other():", // 17
  "    def helper():", // 18
  "        return 0", // 19
  "", // 20
  "    return helper", // 21
  "", // 22
  "", // 23
  "def main():", // 24
  "    return work()", // 25: `work` and, as a further target, `logged`
  "",
].join("\n");

describe("an edge to the decorator whose wrapper a decorated def's name holds", () => {
  const nodes = new Map([
    [
      "run.py",
      [
        { name: "logged", start: 4, end: 9 },
        { name: "wrapper", start: 5, end: 7 },
        { name: "work", start: 12, end: 14, decorators: ["logged"] },
        { name: "other", start: 17, end: 21 },
        { name: "helper", start: 18, end: 19 },
        { name: "main", start: 24, end: 25 },
      ],
    ],
  ]);
  const at = { file: "run.py", pos: offsetOf(DECORATED, 25, "work") };
  const answers = new Map([[`run.py:${at.pos}`, { answered: true, nodes: [{ file: "run.py", name: "work", kind: "function", line: 13 }], nameMismatch: 0, outside: 0, inRepo: 1, places: [{ file: "run.py", line: 13 }] } as CheckerAnswer]]);
  const own = { ...at, dst: "run.py", dstName: "work", start: 12, end: 14, namedFunction: true };
  const toLogged = { ...at, dst: "run.py", dstName: "logged", start: 4, end: 9, namedFunction: true, besideFunction: true };
  const typeBased: JudgedResolution = { resolution: "typeBased" };

  test("is not judged, in its own class, beside the call's own target, which stays right", () => {
    expect(judgeEdge(own, answers, nodes, typeBased)).toBe("right");
    expect(judgeEdge(toLogged, answers, nodes, typeBased)).toBe(DECORATOR_WRAPPER);
  });

  test("a further target that is no such decorator is still counted wrong", () => {
    // A named function holding a nested def, beside the def, but no decorator written above it.
    expect(judgeEdge({ ...toLogged, dstName: "other", start: 17, end: 21 }, answers, nodes, typeBased)).toBe("wrong");
    // The decorator's name, but not a further target beside a def.
    expect(judgeEdge({ ...toLogged, besideFunction: undefined }, answers, nodes, typeBased)).toBe("wrong");
    // A target that holds no nested node returns no wrapper nested in it.
    const flat = new Map([["run.py", nodes.get("run.py")!.filter((n) => n.name !== "wrapper")]]);
    expect(judgeEdge(toLogged, answers, flat, typeBased)).toBe("wrong");
    // The references name another def, with no decorator.
    const naming = new Map([[`run.py:${at.pos}`, { ...answers.get(`run.py:${at.pos}`)!, nodes: [{ file: "run.py", name: "main", kind: "function", line: 24 }] } as CheckerAnswer]]);
    expect(judgeEdge(toLogged, naming, nodes, typeBased)).toBe("wrong");
    // Name-based resolution has no such rule.
    expect(judgeEdge(toLogged, answers, nodes, { resolution: "nameBased" })).toBe("wrong");
  });

  test.skipIf(judgeMissing !== null)("type-based resolution prints the class and runtime edge recall counts the call into the wrapper by the roll-up", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-pydecorated-")));
    try {
      writeFileSync(path.join(repo, "run.py"), DECORATED);
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      }
      // The runtime names the wrapper that ran, by its first line, its decorator's.
      const runtime: RuntimeFile = {
        version: 2,
        python: "3.12.0",
        command: [],
        tests: { passed: 1, failed: 0, errored: 0, skipped: 0 },
        faults: 0,
        errors: [],
        edges: [{ caller: ["run.py", 24, "main"], callee: ["run.py", 5, "logged.<locals>.wrapper"], line: 25, kind: "explicit", via: "call", count: 1 }],
      };
      const { scores, detail } = await measurePython(repo, resolveCommit(repo, "HEAD")!, "typeBased", runtime);
      // `@logged` to logged and `work()` to work are right; `work()` to logged is not judged.
      expect(detail.some((d) => d.startsWith("wrong edge: "))).toBe(false);
      expect(detail.some((d) => d.startsWith("edge precision, by ") && d.includes(", 0 wrong") && d.includes(`, 1 ${DECORATOR_WRAPPER}, such as run.py:25 \`work\``))).toBe(true);
      expect(scores.runtimeEdgeRecall).toMatchObject({ n: 1, of: 1 });
      expect(detail).toContain("runtime edge recall: 1 of 1 explicit edges that map to nodes, 1 of them by the named symbol around a nested callee (0 without that roll-up), 0 missed whose two nodes the graph links at another line");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
