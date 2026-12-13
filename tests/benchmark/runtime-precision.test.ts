// Runtime must-edge precision (tests/benchmark/README.md, "May edges are scored apart"; CODE_GRAPH.md,
// Benchmark detail): each must edge judged against the calls seen at runtime from its node on its line,
// as judged, and again with may edges and without targets that are never what runs. The rules first on
// plain data, then the targets read from a built graph, then the lines scoreRuntime prints. Every
// fixture is invented, and every expectation written from the rule by hand.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, resolveCommit } from "../../src/index.ts";
import type { SourceLanguage } from "../../src/languages/contract.ts";
import { languageTexts, withGraph } from "./graph.ts";
import { classBases, graphLinks, mustEdgeVerdicts, NOT_JUDGED_TARGETS, type NotJudgedTarget, type RuntimeNode, runtimeNodes, scoreRuntime, targetsThatCannotRun } from "./python.ts";
import { RUNTIME_VERSION, type RuntimeEdge, type RuntimeFile } from "./python_runtime.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

/** A folder of the given files, committed, and its commit. */
function commitFixture(prefix: string, sources: Record<string, string>): { dir: string; commit: string } {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]]) {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  return { dir, commit: resolveCommit(dir, "HEAD")! };
}

/** The language whose committed files targetsThatCannotRun and scoreRuntime read for import aliases and decorators. */
const PYTHON_FILES: ReadonlySet<SourceLanguage> = new Set(["python"]);

const NONE: ReadonlyMap<number, NotJudgedTarget> = new Map();
const NO_ROLL: ReadonlyMap<number, number> = new Map();
const call = (caller: number, line: number, callees: number[], lines?: readonly [number, number]) => ({ caller, line, callees, ...(lines === undefined ? {} : { lines }) });

describe("must edges judged against the calls seen at runtime, as judged", () => {
  test("right when an explicit call from the same node on the line reached the target, contradicted when calls stand there and none did, unseen when none stands there", () => {
    const must = [
      { src: 1, line: 3, dst: 10 }, // reached: right
      { src: 1, line: 4, dst: 11 }, // an explicit call there reached 12: contradicted
      { src: 1, line: 5, dst: 13 }, // only an implicit call there: contradicted
      { src: 1, line: 6, dst: 14 }, // no call there: unseen
      { src: 2, line: 3, dst: 10 }, // another node's line 3: unseen
    ];
    const got = mustEdgeVerdicts(must, [], [call(1, 3, [10]), call(1, 4, [12])], [call(1, 5, [13])], NO_ROLL, NONE);
    expect(got.asJudged).toEqual({ right: 1, contradicted: 2, unseen: 2 });
  });

  test("an implicit call that reached the target does not make the edge right", () => {
    const got = mustEdgeVerdicts([{ src: 1, line: 5, dst: 13 }], [], [], [call(1, 5, [13])], NO_ROLL, NONE);
    expect(got.asJudged).toEqual({ right: 0, contradicted: 1, unseen: 0 });
  });

  test("a call into a nested def counts for the named symbol around it, and two defs nested in the same one count for each other", () => {
    // 20 is a named function; 21 and 22 are defs nested in it.
    const around = new Map([
      [21, 20],
      [22, 20],
    ]);
    const must = [
      { src: 1, line: 3, dst: 20 },
      { src: 1, line: 4, dst: 22 },
    ];
    const calls = [call(1, 3, [21]), call(1, 4, [21])];
    expect(mustEdgeVerdicts(must, [], calls, [], around, NONE).asJudged).toEqual({ right: 2, contradicted: 0, unseen: 0 });
    expect(mustEdgeVerdicts(must, [], calls, [], NO_ROLL, NONE).asJudged).toEqual({ right: 0, contradicted: 2, unseen: 0 });
  });

  test("a call that spans lines stands on each line of its span, and no further", () => {
    const must = [
      { src: 1, line: 5, dst: 10 },
      { src: 1, line: 7, dst: 10 },
      { src: 1, line: 8, dst: 10 },
    ];
    expect(mustEdgeVerdicts(must, [], [call(1, 7, [10], [5, 7])], [], NO_ROLL, NONE).asJudged).toEqual({ right: 2, contradicted: 0, unseen: 1 });
  });

  test("a call whose ends map to no node stands nowhere, and no must edges is nothing judged", () => {
    expect(mustEdgeVerdicts([{ src: 1, line: 3, dst: 10 }], [], [{ unmapped: "the callee: no node starts on its line" }], [], NO_ROLL, NONE).asJudged).toEqual({ right: 0, contradicted: 0, unseen: 1 });
    expect(mustEdgeVerdicts([], [], [call(1, 3, [10])], [], NO_ROLL, NONE)).toEqual({
      asJudged: { right: 0, contradicted: 0, unseen: 0 },
      withMay: { right: 0, rightByMay: 0, rightByConstructor: 0, rightThroughWrapper: 0, throughWrapperUnsure: 0, notJudged: { variable: 0, protocol: 0, abstract: 0, unnamedClass: 0 }, contradicted: 0, implicitConfirms: 0, unseen: 0 },
    });
  });
});

describe("must edges judged with may edges and without targets that cannot run", () => {
  test("a contradicted must edge to a base-class method is right when a may edge of the same call names the override a call there reached", () => {
    // `pump.start()` on line 3 at position 40: a must edge to Pump.start (10), may edges to Rotary.start (11) and Piston.start (12); the tests ran Rotary.start.
    const must = [{ src: 1, line: 3, pos: 40, dst: 10 }];
    const may = [
      { src: 1, line: 3, pos: 40, dst: 11 },
      { src: 1, line: 3, pos: 40, dst: 12 },
    ];
    const got = mustEdgeVerdicts(must, may, [call(1, 3, [11])], [], NO_ROLL, NONE);
    // The row as judged does not move.
    expect(got.asJudged).toEqual({ right: 0, contradicted: 1, unseen: 0 });
    expect(got.withMay).toMatchObject({ right: 0, rightByMay: 1, contradicted: 0 });
  });

  test("with two calls on one line, a may edge of the other call does not clear a contradicted must edge; one of the same call does", () => {
    // `self.maker(p.start())` on line 5: `self.maker` at position 40 has a must edge to Cog (10), but Gear (11) ran;
    // `p.start` at position 51 has a must edge to Pump.start (20) and a may edge to Rotary.start (21), which ran.
    const must = [
      { src: 1, line: 5, pos: 40, dst: 10 },
      { src: 1, line: 5, pos: 51, dst: 20 },
    ];
    const ran = [call(1, 5, [11]), call(1, 5, [21])];
    expect(mustEdgeVerdicts(must, [{ src: 1, line: 5, pos: 51, dst: 21 }], ran, [], NO_ROLL, NONE).withMay).toMatchObject({ rightByMay: 1, contradicted: 1 });
    // A may edge of `self.maker`'s own call that names Gear clears it.
    const both = [
      { src: 1, line: 5, pos: 51, dst: 21 },
      { src: 1, line: 5, pos: 40, dst: 11 },
    ];
    expect(mustEdgeVerdicts(must, both, ran, [], NO_ROLL, NONE).withMay).toMatchObject({ rightByMay: 2, contradicted: 0 });
  });

  test("with no position on the must edge or on the may edge, the may edge clears nothing", () => {
    const ran = [call(1, 3, [11])];
    for (const [g, m] of [
      [{ src: 1, line: 3, dst: 10 }, { src: 1, line: 3, pos: 40, dst: 11 }],
      [{ src: 1, line: 3, pos: 40, dst: 10 }, { src: 1, line: 3, dst: 11 }],
      [{ src: 1, line: 3, pos: null, dst: 10 }, { src: 1, line: 3, pos: null, dst: 11 }],
    ]) {
      expect(mustEdgeVerdicts([g!], [m!], ran, [], NO_ROLL, NONE).withMay).toMatchObject({ rightByMay: 0, contradicted: 1 });
    }
  });

  test("an implicit call reaching the may edge's target, or a def nested in it, counts too", () => {
    const must = [{ src: 1, line: 3, pos: 40, dst: 10 }];
    expect(mustEdgeVerdicts(must, [{ src: 1, line: 3, pos: 40, dst: 11 }], [], [call(1, 3, [11])], NO_ROLL, NONE).withMay.rightByMay).toBe(1);
    expect(mustEdgeVerdicts(must, [{ src: 1, line: 3, pos: 40, dst: 11 }], [call(1, 3, [31])], [], new Map([[31, 11]]), NONE).withMay.rightByMay).toBe(1);
  });

  test("it stays contradicted when no may edge does: none there, one of another line, node or position, or one whose target no call reached", () => {
    const must = [{ src: 1, line: 3, pos: 40, dst: 10 }];
    const ran = [call(1, 3, [11])];
    for (const may of [[], [{ src: 1, line: 4, pos: 40, dst: 11 }], [{ src: 2, line: 3, pos: 40, dst: 11 }], [{ src: 1, line: 3, pos: 41, dst: 11 }], [{ src: 1, line: 3, pos: 40, dst: 12 }]]) {
      expect(mustEdgeVerdicts(must, may, ran, [], NO_ROLL, NONE).withMay).toMatchObject({ rightByMay: 0, contradicted: 1 });
    }
  });

  test("a contradicted edge whose target cannot run is not judged, counted in its own class; a right or unseen one is counted as before", () => {
    const cannotRun = new Map<number, NotJudgedTarget>([
      [10, "variable"],
      [11, "protocol"],
      [12, "abstract"],
      [13, "unnamedClass"],
    ]);
    const must = [10, 11, 12, 13].map((dst, i) => ({ src: 1, line: 3 + i, dst }));
    const ran = [3, 4, 5, 6].map((line) => call(1, line, [99]));
    const got = mustEdgeVerdicts([...must, { src: 1, line: 9, dst: 10 }, { src: 1, line: 10, dst: 13 }], [], [...ran, call(1, 9, [10])], [], NO_ROLL, cannotRun);
    expect(got.asJudged).toEqual({ right: 1, contradicted: 4, unseen: 1 });
    expect(got.withMay).toEqual({ right: 1, rightByMay: 0, rightByConstructor: 0, rightThroughWrapper: 0, throughWrapperUnsure: 0, notJudged: { variable: 1, protocol: 1, abstract: 1, unnamedClass: 1 }, contradicted: 0, implicitConfirms: 0, unseen: 1 });
  });

  test("a may edge that names what ran is counted before the target's class", () => {
    const got = mustEdgeVerdicts([{ src: 1, line: 3, pos: 40, dst: 10 }], [{ src: 1, line: 3, pos: 40, dst: 11 }], [call(1, 3, [11])], [], NO_ROLL, new Map([[10, "abstract" as const]]));
    expect(got.withMay).toMatchObject({ rightByMay: 1, rightByConstructor: 0, rightThroughWrapper: 0, notJudged: { abstract: 0 } });
  });

  test("still contradicted counts how many an implicit call confirms", () => {
    const must = [
      { src: 1, line: 3, dst: 10 },
      { src: 1, line: 4, dst: 10 },
    ];
    const got = mustEdgeVerdicts(must, [], [call(1, 3, [12]), call(1, 4, [12])], [call(1, 3, [10])], NO_ROLL, NONE);
    expect(got.withMay).toMatchObject({ contradicted: 2, implicitConfirms: 1 });
  });
});

describe("must edges right by the class's own constructor or through a decorator's wrapper", () => {
  test("a contradicted edge to a class is right by its own constructor when a call there, explicit or implicit, reached that class's __init__ or __new__", () => {
    // `Part()` on line 3 and 4: a must edge to class Part (20), whose own __init__ is 21 and own __new__ 22; Part is defined inside a function.
    const own = new Map([[20, [21, 22]]]);
    const cannotRun = new Map<number, NotJudgedTarget>([[20, "unnamedClass"]]);
    const must = [
      { src: 1, line: 3, dst: 20 },
      { src: 1, line: 4, dst: 20 },
    ];
    const got = mustEdgeVerdicts(must, [], [call(1, 3, [21])], [call(1, 4, [22])], NO_ROLL, cannotRun, { ownConstructors: own });
    // The row as judged does not move.
    expect(got.asJudged).toEqual({ right: 0, contradicted: 2, unseen: 0 });
    expect(got.withMay).toMatchObject({ rightByConstructor: 2, notJudged: { unnamedClass: 0 }, contradicted: 0 });
  });

  test("a contradicted edge straight to a class's own __init__ is right by the class's own constructor when a call there started it, and stays contradicted when calls stand there and none did", () => {
    // Part (20) writes its own __init__ (21): line 3 started it by an implicit call, line 4 ran only another node.
    const own = new Map([[20, [21]]]);
    const must = [
      { src: 1, line: 3, dst: 21 },
      { src: 1, line: 4, dst: 21 },
    ];
    const got = mustEdgeVerdicts(must, [], [call(1, 4, [99])], [call(1, 3, [21])], NO_ROLL, NONE, { ownConstructors: own });
    expect(got.asJudged).toEqual({ right: 0, contradicted: 2, unseen: 0 });
    expect(got.withMay).toMatchObject({ rightByConstructor: 1, contradicted: 1 });
  });

  test("a subclass's or a base's constructor does not count, nor one reached on another line, and with none reached the class stays in its not-judged class", () => {
    // Part (20) owns 21; its base Frame (30) owns 31; its subclass Shard (40) owns 41.
    const own = new Map([
      [20, [21]],
      [30, [31]],
      [40, [41]],
    ]);
    const cannotRun = new Map<number, NotJudgedTarget>([[20, "unnamedClass"]]);
    const must = [3, 4, 5, 6].map((line) => ({ src: 1, line, dst: 20 }));
    const ran = [call(1, 3, [31]), call(1, 4, [41]), call(1, 5, [99]), call(1, 6, [99]), call(1, 7, [21])];
    const got = mustEdgeVerdicts(must, [], ran, [], NO_ROLL, cannotRun, { ownConstructors: own });
    expect(got.withMay).toMatchObject({ rightByConstructor: 0, notJudged: { unnamedClass: 4 } });
  });

  test("an edge to a decorated def is right through its decorator's wrapper, as judged too, when a call of the same node and line was followed to it", () => {
    // `fill(1)` on line 3 reached the wrapper 51 nested in decorator 50; the runtime followed it to fill (60).
    const must = [{ src: 1, line: 3, dst: 60 }];
    const got = mustEdgeVerdicts(must, [], [call(1, 3, [51])], [], new Map([[51, 50]]), NONE, { throughWrapper: [call(1, 3, [60])] });
    expect(got.asJudged).toEqual({ right: 1, contradicted: 0, unseen: 0 });
    expect(got.withMay).toMatchObject({ rightThroughWrapper: 1, contradicted: 0 });
  });

  test("with no call followed through a wrapper to the target, or one of another node or line, it stays contradicted", () => {
    const must = [{ src: 1, line: 3, dst: 60 }];
    for (const throughWrapper of [[], [call(2, 3, [60])], [call(1, 4, [60])], [call(1, 3, [61])]]) {
      const got = mustEdgeVerdicts(must, [], [call(1, 3, [51])], [], NO_ROLL, NONE, { throughWrapper });
      expect(got.asJudged).toEqual({ right: 0, contradicted: 1, unseen: 0 });
      expect(got.withMay).toMatchObject({ rightThroughWrapper: 0, contradicted: 1 });
    }
  });

  test("the first rule that holds decides: a may edge, then the class's own constructor, then the wrapper, then the not-judged class", () => {
    const own = new Map([[20, [21]]]);
    const cannotRun = new Map<number, NotJudgedTarget>([[20, "unnamedClass"]]);
    const evidence = { ownConstructors: own, throughWrapper: [call(1, 3, [20]), call(1, 4, [20])] };
    const must = [3, 4, 5].map((line) => ({ src: 1, line, pos: 40, dst: 20 }));
    // Line 3: a may edge names what ran and the constructor ran too; line 4: the constructor and the wrapper; line 5: the class's not-judged class alone.
    const ran = [call(1, 3, [11, 21]), call(1, 4, [21]), call(1, 5, [99])];
    const got = mustEdgeVerdicts(must, [{ src: 1, line: 3, pos: 40, dst: 11 }], ran, [], NO_ROLL, cannotRun, evidence);
    expect(got.withMay).toMatchObject({ rightByMay: 1, rightByConstructor: 1, rightThroughWrapper: 0, notJudged: { unnamedClass: 1 }, contradicted: 0 });
    const wrapperFirst = mustEdgeVerdicts([{ src: 1, line: 4, dst: 20 }], [], [call(1, 4, [99])], [], NO_ROLL, cannotRun, evidence);
    expect(wrapperFirst.withMay).toMatchObject({ rightThroughWrapper: 1, notJudged: { unnamedClass: 0 } });
  });

  test("an edge right through the wrapper only by an unsure callee is right and counted apart; one a sure callee reached is not", () => {
    // `a.save()` on line 3 and `b.save()` on line 4 reached the wrapper of one decorator; the runtime cannot tell Tray.save (60) from Rack.save (61).
    // `seal()` on line 5 reached the wrapper too and was followed to seal (62) alone.
    const throughWrapper = [
      { ...call(1, 3, [60, 61]), unsure: [60, 61] },
      { ...call(1, 4, [60, 61]), unsure: [60, 61] },
      call(1, 5, [62]),
    ];
    const must = [
      { src: 1, line: 3, dst: 60 },
      { src: 1, line: 4, dst: 60 }, // the wrong sibling: still right, and unsure
      { src: 1, line: 5, dst: 62 },
    ];
    const got = mustEdgeVerdicts(must, [], [call(1, 3, [51]), call(1, 4, [51]), call(1, 5, [51])], [], NO_ROLL, NONE, { throughWrapper });
    expect(got.asJudged).toEqual({ right: 3, contradicted: 0, unseen: 0 });
    expect(got.withMay).toMatchObject({ rightThroughWrapper: 3, throughWrapperUnsure: 2, contradicted: 0 });
  });

  test("a sure call on the same line that reached the target keeps the edge out of the unsure count", () => {
    const throughWrapper = [{ ...call(1, 3, [60, 61]), unsure: [60, 61] }, call(1, 3, [60])];
    const got = mustEdgeVerdicts([{ src: 1, line: 3, dst: 60 }], [], [call(1, 3, [51])], [], NO_ROLL, NONE, { throughWrapper });
    expect(got.withMay).toMatchObject({ rightThroughWrapper: 1, throughWrapperUnsure: 0 });
  });
});

describe("a class's bases read from its signature", () => {
  test("each base's dotted name, its subscript dropped, keyword arguments and starred ones left out", () => {
    expect(classBases("class Sink(Protocol):")).toEqual(["Protocol"]);
    expect(classBases("class Source( Tank, typing_extensions.Protocol[int, str], ):")).toEqual(["Tank", "typing_extensions.Protocol"]);
    expect(classBases("class Meta(Base, metaclass=Registry, *extra):")).toEqual(["Base"]);
    expect(classBases("class Box[T](Generic[T]):")).toEqual(["Generic"]);
  });

  test("a class with no parentheses, or a signature of another shape, has none", () => {
    expect(classBases("class Plain:")).toEqual([]);
    expect(classBases("def f(a, b):")).toEqual([]);
  });
});

describe("targets that are never what runs, read from a built graph", () => {
  const SOURCES: Record<string, string> = {
    "ports.py": [
      "from typing import Protocol", // 1
      "import typing_extensions", // 2
      "", // 3
      "", // 4
      "class Sink(Protocol):", // 5
      "    def put(self, x): ...", // 6
      "", // 7
      "", // 8
      "class Source(typing_extensions.Protocol[int]):", // 9
      "    def take(self): ...", // 10
      "",
    ].join("\n"),
    "pumps.py": [
      "import abc", // 1
      "from abc import ABC, abstractmethod", // 2
      "", // 3
      "", // 4
      "class Pump(ABC):", // 5
      "    @abstractmethod", // 6
      "    def start(self): ...", // 7
      "", // 8
      "    @abc.abstractmethod", // 9
      "    def halt(self): ...", // 10
      "", // 11
      "    def reset(self):", // 12
      "        return 0", // 13
      "",
    ].join("\n"),
    "marks.py": ["def abstractmethod(f):", "    return f", ""].join("\n"),
    "lookalike.py": [
      "from marks import abstractmethod", // 1
      "", // 2
      "", // 3
      "class Protocol:", // 4
      "    def put(self, x):", // 5
      "        return x", // 6
      "", // 7
      "", // 8
      "class Valve(Protocol):", // 9
      "    def put(self, x):", // 10
      "        return x", // 11
      "", // 12
      "    @abstractmethod", // 13
      "    def shut(self):", // 14
      "        return 1", // 15
      "",
    ].join("\n"),
    "tanks.py": [
      "from dataclasses import dataclass", // 1
      "from typing import NamedTuple", // 2
      "", // 3
      "", // 4
      "class Coord(NamedTuple):", // 5
      "    x: int", // 6
      "", // 7
      "", // 8
      "@dataclass", // 9
      "class Seed:", // 10
      "    n: int", // 11
      "", // 12
      "", // 13
      "class Fault(Exception):", // 14
      "    pass", // 15
      "", // 16
      "", // 17
      "class Tank:", // 18
      "    def __init__(self):", // 19
      "        self.level = 0", // 20
      "", // 21
      "", // 22
      "class BigTank(Tank):", // 23
      "    pass", // 24
      "", // 25
      "", // 26
      "def build():", // 27
      "    class Part:", // 28
      "        def __init__(self):", // 29
      "            pass", // 30
      "    return Part()", // 31
      "", // 32
      "", // 33
      "limit = 3", // 34
      "", // 35
      "", // 36
      "def mold():", // 37
      "    class Bit:", // 38
      "        pass", // 39
      "    return Bit()", // 40
      "",
    ].join("\n"),
  };
  let fixture = { dir: "", commit: "" };
  beforeAll(() => {
    fixture = commitFixture("code-graph-benchmark-must-targets-", SOURCES);
  });
  afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

  test("a variable, a Protocol's method, an abstract method and a class the runtime cannot name are each their own class; a class or decorator merely named like one is none", async () => {
    const got = await withGraph(fixture.dir, fixture.commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      const cannotRun = targetsThatCannotRun(db, languageTexts(fixture.dir, fixture.commit, PYTHON_FILES));
      const rows = db.query("SELECT id, path, qualified_name AS qualified FROM symbols WHERE layer = ? AND kind != 'file'").all(BASE_LAYER) as { id: number; path: string; qualified: string }[];
      return { nodes, classes: Object.fromEntries(rows.map((r) => [`${r.path} ${r.qualified}`, cannotRun.get(r.id) ?? "judged"])) };
    });
    expect(got.nodes.size).toBe(5);
    expect(got.classes).toMatchObject({
      // A class with no __init__ or __new__ in its repo chain, a Protocol and an ABC among them.
      "ports.py Sink": "unnamedClass",
      "pumps.py Pump": "unnamedClass",
      "ports.py Sink.put": "protocol",
      "ports.py Source.take": "protocol",
      "pumps.py Pump.start": "abstract",
      "pumps.py Pump.halt": "abstract",
      "pumps.py Pump.reset": "judged",
      "marks.py abstractmethod": "judged",
      "lookalike.py Protocol.put": "judged",
      "lookalike.py Valve.put": "judged",
      "lookalike.py Valve.shut": "judged",
      "tanks.py Coord": "unnamedClass",
      "tanks.py Coord.x": "variable",
      "tanks.py Seed": "unnamedClass",
      "tanks.py Fault": "unnamedClass",
      "tanks.py Tank": "judged",
      "tanks.py Tank.__init__": "judged",
      "tanks.py Tank.level": "variable",
      "tanks.py BigTank": "judged",
      "tanks.py build": "judged",
      // A class defined inside a function that writes its own __init__ is judged: the runtime names its __init__.
      "tanks.py Part": "judged",
      "tanks.py Part.__init__": "judged",
      // One that writes no __init__ or __new__ of its own is not.
      "tanks.py Bit": "unnamedClass",
      "tanks.py limit": "variable",
    });
  });
});

describe("scoreRuntime prints both rows of must-edge precision and the classes", () => {
  const SOURCES: Record<string, string> = {
    "plant.py": [
      "from abc import ABC, abstractmethod", // 1
      "", // 2
      "", // 3
      "class Pump(ABC):", // 4
      "    @abstractmethod", // 5
      "    def start(self): ...", // 6
      "", // 7
      "", // 8
      "class Rotary(Pump):", // 9
      "    def start(self):", // 10
      "        return 1", // 11
      "", // 12
      "", // 13
      "class Gauge:", // 14
      "    pass", // 15
      "", // 16
      "", // 17
      "def level():", // 18
      "    return 2", // 19
      "", // 20
      "", // 21
      "def drain():", // 22
      "    return 3", // 23
      "", // 24
      "", // 25
      "def operate(p: Pump):", // 26
      "    level()", // 27
      "    Gauge()", // 28
      "    p.start()", // 29
      "    drain()", // 30
      "    level()", // 31
      "",
    ].join("\n"),
  };
  const OPERATE: RuntimeEdge["caller"] = ["plant.py", 26, "operate"];
  const LEVEL: RuntimeEdge["callee"] = ["plant.py", 18, "level"];
  const DRAIN: RuntimeEdge["callee"] = ["plant.py", 22, "drain"];
  const ROTARY: RuntimeEdge["callee"] = ["plant.py", 10, "Rotary.start"];
  const answer: RuntimeFile = {
    version: RUNTIME_VERSION,
    python: "3.12",
    command: [],
    tests: { passed: 1, failed: 0, errored: 0, skipped: 0 },
    faults: 0,
    errors: [],
    edges: [
      // `level()`: right.
      { caller: OPERATE, callee: LEVEL, line: 27, kind: "explicit", via: "call", count: 1 },
      // `Gauge()` writes no __init__, so no explicit call names it; an implicit call stands on the line.
      { caller: OPERATE, callee: LEVEL, line: 28, kind: "implicit", via: "property", count: 1 },
      // `p.start()` ran Rotary.start, which a may edge names.
      { caller: OPERATE, callee: ROTARY, line: 29, kind: "explicit", via: "call", count: 1 },
      // `drain()`: an explicit call to another node, and an implicit one to drain.
      { caller: OPERATE, callee: LEVEL, line: 30, kind: "explicit", via: "call", count: 1 },
      { caller: OPERATE, callee: DRAIN, line: 30, kind: "implicit", via: "property", count: 1 },
      // Line 31 never ran.
    ],
  };
  let fixture = { dir: "", commit: "" };
  beforeAll(() => {
    fixture = commitFixture("code-graph-benchmark-must-precision-", SOURCES);
  });
  afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

  test("as judged, then with may edges and without targets that cannot run, each class with its count", async () => {
    const got = await withGraph(fixture.dir, fixture.commit, {}, (db) => {
      const nodes = runtimeNodes(db);
      const id = (qualified: string) => nodes.get("plant.py")!.find((n: RuntimeNode) => n.qualified === qualified)!.id;
      // `p.start()`: a must edge to Pump.start and a may edge to Rotary.start, written by hand as the build writes them.
      if (!graphLinks(db, nodes).some((g) => g.line === 29)) {
        db.prepare("INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, call_state) VALUES (?, ?, ?, 'start', 'calls', 'exact', 29, 600, 'resolved')").run(BASE_LAYER, id("operate"), id("Pump.start"));
      }
      db.prepare("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, 'calls', 29, 600, 1, 'override')").run(BASE_LAYER, id("operate"), id("Rotary.start"));
      return { links: graphLinks(db, nodes).filter((g) => g.src === id("operate")).length, score: scoreRuntime(db, answer, languageTexts(fixture.dir, fixture.commit, PYTHON_FILES)) };
    });
    // level, Gauge, p.start, drain, level.
    expect(got.links).toBe(5);
    expect(got.score.must.asJudged).toEqual({ right: 1, contradicted: 3, unseen: 1 });
    expect(got.score.must.withMay).toEqual({ right: 1, rightByMay: 1, rightByConstructor: 0, rightThroughWrapper: 0, throughWrapperUnsure: 0, notJudged: { variable: 0, protocol: 0, abstract: 0, unnamedClass: 1 }, contradicted: 1, implicitConfirms: 1, unseen: 1 });
    expect(got.score.detail).toContain("runtime must-edge precision, as judged: 1 right, 3 contradicted, 25.0% (1/4) right; 1 unseen, on lines where no call from their node was seen, not judged");
    expect(got.score.detail).toContain(
      "runtime must-edge precision, judged with may edges and without targets that cannot run: 1 right, 1 right by a may edge, 0 right by the class's own constructor, 0 right through its decorator's wrapper (0 of them where the runtime cannot tell the target from a same-named decorated def), 1 still contradicted (1 of them confirmed by an implicit call), 66.7% (2/3) right; 1 not judged, a target that is never what runs; 1 unseen, not judged",
    );
    for (const [k, n] of [["variable", 0], ["protocol", 0], ["abstract", 0], ["unnamedClass", 1]] as const) expect(got.score.detail).toContain(`runtime must edges not judged, ${NOT_JUDGED_TARGETS[k]}: ${n}`);
  });
});

describe("targets that are never what runs, through the aliases a file's imports give", () => {
  const SOURCES: Record<string, string> = {
    "ports.py": [
      "import typing as t", // 1
      "import typing_extensions as te", // 2
      "from typing import (", // 3
      "    Any,", // 4
      "    Protocol as Port,  # the base of Drain", // 5
      ")", // 6
      "import abc as a", // 7
      "from abc import abstractmethod as am", // 8
      "from shapes import Protocol as Shape", // 9
      "from shapes import abstractmethod as mark", // 10
      "import shapes as sh", // 11
      "", // 12
      "", // 13
      "class Sink(t.Protocol[int]):", // 14
      "    def put(self, x): ...", // 15
      "", // 16
      "", // 17
      "class Source(te.Protocol):", // 18
      "    def take(self): ...", // 19
      "", // 20
      "", // 21
      "class Drain(Port):", // 22
      "    def pour(self): ...", // 23
      "", // 24
      "", // 25
      "class Valve(Shape):", // 26
      "    def shut(self):", // 27
      "        return 1", // 28
      "", // 29
      "", // 30
      "class Lever(sh.Protocol):", // 31
      "    def pull(self):", // 32
      "        return 1", // 33
      "", // 34
      "", // 35
      "class Pump:", // 36
      "    @a.abstractmethod", // 37
      "    def start(self): ...", // 38
      "", // 39
      "    @am", // 40
      "    def halt(self): ...", // 41
      "", // 42
      "    @mark", // 43
      "    def reset(self):", // 44
      "        return 0", // 45
      "", // 46
      "    @sh.abstractmethod", // 47
      "    def flush(self):", // 48
      "        return 0", // 49
      "",
    ].join("\n"),
    "shapes.py": ["class Protocol:", "    pass", "", "", "def abstractmethod(f):", "    return f", ""].join("\n"),
  };
  let fixture = { dir: "", commit: "" };
  beforeAll(() => {
    fixture = commitFixture("code-graph-benchmark-must-aliases-", SOURCES);
  });
  afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

  test("Protocol behind a module alias or a name alias of typing or typing_extensions, and abstractmethod behind an alias of abc, are not judged; the same spelling from a repo module is", async () => {
    const got = await withGraph(fixture.dir, fixture.commit, {}, (db) => {
      const cannotRun = targetsThatCannotRun(db, languageTexts(fixture.dir, fixture.commit, PYTHON_FILES));
      const rows = db.query("SELECT id, qualified_name AS qualified FROM symbols WHERE layer = ? AND path = 'ports.py' AND kind = 'method'").all(BASE_LAYER) as { id: number; qualified: string }[];
      return Object.fromEntries(rows.map((r) => [r.qualified, cannotRun.get(r.id) ?? "judged"]));
    });
    expect(got).toEqual({
      "Sink.put": "protocol",
      "Source.take": "protocol",
      "Drain.pour": "protocol",
      "Valve.shut": "judged",
      "Lever.pull": "judged",
      "Pump.start": "abstract",
      "Pump.halt": "abstract",
      "Pump.reset": "judged",
      "Pump.flush": "judged",
    });
  });

  test("with no committed text of the file, no alias is read, and a bare or literal spelling still counts", async () => {
    const got = await withGraph(fixture.dir, fixture.commit, {}, (db) => {
      const cannotRun = targetsThatCannotRun(db, new Map());
      const rows = db.query("SELECT id, qualified_name AS qualified FROM symbols WHERE layer = ? AND path = 'ports.py' AND kind = 'method'").all(BASE_LAYER) as { id: number; qualified: string }[];
      return Object.fromEntries(rows.map((r) => [r.qualified, cannotRun.get(r.id) ?? "judged"]));
    });
    // `@am` is stored by the graph as the call of abc's abstractmethod it is, so it needs no text.
    expect(got).toMatchObject({ "Sink.put": "judged", "Source.take": "judged", "Drain.pour": "judged", "Pump.start": "judged", "Pump.halt": "abstract" });
  });
});

describe("Protocol and abstractmethod count only from the standard library's modules", () => {
  const SOURCES: Record<string, string> = {
    "kit/__init__.py": "",
    "kit/typing.py": ["class Protocol:", "    pass", ""].join("\n"),
    "kit/abc.py": ["def other(f):", "    return f", ""].join("\n"),
    "loose.py": [
      "from kit import typing", // 1
      "from kit import abc", // 2
      "", // 3
      "", // 4
      "class Valve(typing.Protocol):", // 5
      "    def shut(self):", // 6
      "        return 1", // 7
      "", // 8
      "", // 9
      "class Pump:", // 10
      "    @abc.abstractmethod", // 11
      "    def start(self):", // 12
      "        return 0", // 13
      "",
    ].join("\n"),
    "kit/near.py": [
      "from . import typing", // 1
      "from . import abc", // 2
      "", // 3
      "", // 4
      "class Gate(typing.Protocol):", // 5
      "    def open(self):", // 6
      "        return 1", // 7
      "", // 8
      "", // 9
      "class Fan:", // 10
      "    @abc.abstractmethod", // 11
      "    def spin(self):", // 12
      "        return 0", // 13
      "",
    ].join("\n"),
    "plain.py": [
      "import typing", // 1
      "import abc", // 2
      "", // 3
      "", // 4
      "class Sink(typing.Protocol):", // 5
      "    def put(self, x): ...", // 6
      "", // 7
      "", // 8
      "class Motor:", // 9
      "    @abc.abstractmethod", // 10
      "    def run(self): ...", // 11
      "",
    ].join("\n"),
  };
  let fixture = { dir: "", commit: "" };
  beforeAll(() => {
    fixture = commitFixture("code-graph-benchmark-must-stdlib-", SOURCES);
  });
  afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

  test("a base `typing.Protocol` or a decorator `abc.abstractmethod` whose `typing` or `abc` a repo package or a relative import binds is judged; a plain `import typing` or `import abc` is not", async () => {
    const got = await withGraph(fixture.dir, fixture.commit, {}, (db) => {
      const cannotRun = targetsThatCannotRun(db, languageTexts(fixture.dir, fixture.commit, PYTHON_FILES));
      const rows = db.query("SELECT id, path, qualified_name AS qualified FROM symbols WHERE layer = ? AND kind = 'method'").all(BASE_LAYER) as { id: number; path: string; qualified: string }[];
      return Object.fromEntries(rows.map((r) => [`${r.path} ${r.qualified}`, cannotRun.get(r.id) ?? "judged"]));
    });
    expect(got).toMatchObject({
      "loose.py Valve.shut": "judged",
      "loose.py Pump.start": "judged",
      "kit/near.py Gate.open": "judged",
      "kit/near.py Fan.spin": "judged",
      "plain.py Sink.put": "protocol",
      "plain.py Motor.run": "abstract",
    });
  });
});

describe("scoreRuntime counts must edges right by the class's own constructor and through a decorator's wrapper", () => {
  const SOURCES: Record<string, string> = {
    "works.py": [
      "import functools", // 1
      "", // 2
      "", // 3
      "def logged(fn):", // 4
      "    def wrapper(*args):", // 5
      "        return fn(*args)", // 6
      "    return wrapper", // 7
      "", // 8
      "", // 9
      "@logged", // 10
      "def fill(n):", // 11
      "    return n", // 12
      "", // 13
      "", // 14
      "@logged", // 15
      "def drain(n):", // 16
      "    return n", // 17
      "", // 18
      "", // 19
      "@functools.cache", // 20
      "def peak(n):", // 21
      "    return n", // 22
      "", // 23
      "", // 24
      "def probe():", // 25
      "    return 0", // 26
      "", // 27
      "", // 28
      "class Frame:", // 29
      "    def __init__(self):", // 30
      "        self.ok = True", // 31
      "", // 32
      "", // 33
      "def build():", // 34
      "    class Part:", // 35
      "        def __init__(self):", // 36
      "            self.n = 0", // 37
      "", // 38
      "    class Shard(Frame):", // 39
      "        pass", // 40
      "", // 41
      "    Part()", // 42
      "    Shard()", // 43
      "", // 44
      "", // 45
      "def run():", // 46
      "    fill(1)", // 47
      "    drain(2)", // 48
      "    peak(probe())", // 49
      "",
    ].join("\n"),
  };
  const MODULE: RuntimeEdge["caller"] = ["works.py", 1, "<module>"];
  const LOGGED: RuntimeEdge["callee"] = ["works.py", 4, "logged"];
  const WRAPPER: RuntimeEdge["callee"] = ["works.py", 5, "logged.<locals>.wrapper"];
  const BUILD: RuntimeEdge["caller"] = ["works.py", 34, "build"];
  const RUN: RuntimeEdge["caller"] = ["works.py", 46, "run"];
  const answer = (edges: RuntimeEdge[]): RuntimeFile => ({ version: RUNTIME_VERSION, python: "3.12", command: [], tests: { passed: 1, failed: 0, errored: 0, skipped: 0 }, faults: 0, errors: [], edges });
  const explicit = (caller: RuntimeEdge["caller"], callee: RuntimeEdge["callee"], line: number, cls?: RuntimeEdge["class"]): RuntimeEdge => ({ caller, callee, line, kind: "explicit", via: "call", count: 1, ...(cls === undefined ? {} : { class: cls }) });
  const EDGES: RuntimeEdge[] = [
    // Applying `@logged` to fill and to drain resolves each decorator to logged.
    explicit(MODULE, LOGGED, 10),
    explicit(MODULE, LOGGED, 15),
    // `Part()` started Part's own __init__; `Shard()` started its base Frame's. The runtime names each class with `<locals>`, which maps to its type node in `build`.
    explicit(BUILD, ["works.py", 36, "build.<locals>.Part.__init__"], 42, ["works.py", "build.<locals>.Part"]),
    explicit(BUILD, ["works.py", 30, "Frame.__init__"], 43, ["works.py", "build.<locals>.Shard"]),
    // `fill(1)` reached logged's wrapper, which the runtime records calling fill.
    explicit(RUN, WRAPPER, 47),
    explicit(WRAPPER, ["works.py", 10, "fill"], 6),
    // `drain(2)` reached the wrapper too, with no record of the wrapper calling drain.
    explicit(RUN, WRAPPER, 48),
    // `peak(probe())`: the cache answered, so only probe ran.
    explicit(RUN, ["works.py", 25, "probe"], 49),
  ];
  let fixture = { dir: "", commit: "" };
  beforeAll(() => {
    fixture = commitFixture("code-graph-benchmark-must-wrapper-", SOURCES);
  });
  afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

  const score = (edges: RuntimeEdge[]) => withGraph(fixture.dir, fixture.commit, {}, (db) => scoreRuntime(db, answer(edges), languageTexts(fixture.dir, fixture.commit, PYTHON_FILES)));

  test("Part and Shard, classes defined inside a function, are right by the class constructed, and fill through logged's wrapper is right; drain, with no record of the wrapper calling it, and peak, under a decorator from outside the repo, stay contradicted", async () => {
    const got = await score(EDGES);
    // logged twice, probe, Part, Shard and fill, through logged's wrapper, are right; drain and peak are contradicted.
    expect(got.must.asJudged).toEqual({ right: 6, contradicted: 2, unseen: 0 });
    expect(got.must.withMay).toEqual({ right: 5, rightByMay: 0, rightByConstructor: 0, rightThroughWrapper: 1, throughWrapperUnsure: 0, notJudged: { variable: 0, protocol: 0, abstract: 0, unnamedClass: 0 }, contradicted: 2, implicitConfirms: 0, unseen: 0 });
    expect(got.detail).toContain("runtime must-edge precision, as judged: 6 right, 2 contradicted, 75.0% (6/8) right; 0 unseen, on lines where no call from their node was seen, not judged");
    expect(got.detail).toContain(
      "runtime must-edge precision, judged with may edges and without targets that cannot run: 5 right, 0 right by a may edge, 0 right by the class's own constructor, 1 right through its decorator's wrapper (0 of them where the runtime cannot tell the target from a same-named decorated def), 2 still contradicted (0 of them confirmed by an implicit call), 75.0% (6/8) right; 0 not judged, a target that is never what runs; 0 unseen, not judged",
    );
  });

  test("Part, a class defined inside a function with its own __init__, stays contradicted when a call stood on its line and Part was never constructed; Shard stays right", async () => {
    const PART_LINE = 42;
    const got = await score([...EDGES.filter((e) => !(e.caller === BUILD && e.line === PART_LINE)), explicit(BUILD, ["works.py", 25, "probe"], PART_LINE)]);
    expect(got.must.asJudged).toEqual({ right: 5, contradicted: 3, unseen: 0 });
    expect(got.must.withMay).toMatchObject({ rightByConstructor: 0, rightThroughWrapper: 1, notJudged: { unnamedClass: 0 }, contradicted: 3 });
  });

  test("without the record of the wrapper calling fill, fill stays contradicted", async () => {
    const got = await score(EDGES.filter((e) => e.caller !== WRAPPER));
    expect(got.must.asJudged).toEqual({ right: 5, contradicted: 3, unseen: 0 });
    expect(got.must.withMay).toMatchObject({ rightByConstructor: 0, rightThroughWrapper: 0, contradicted: 3 });
  });

  test("without the run call applying the decorator, logged is not known as fill's decorator, and fill stays contradicted", async () => {
    const got = await score(EDGES.filter((e) => e.line !== 10));
    expect(got.must.withMay).toMatchObject({ rightThroughWrapper: 0, contradicted: 3 });
  });
});

describe("scoreRuntime counts the wrapper edges whose target the runtime cannot tell from a same-named decorated def", () => {
  const SOURCES: Record<string, string> = {
    "shelf.py": [
      "def traced(fn):", // 1
      "    def inner(*args):", // 2
      "        return fn(*args)", // 3
      "    return inner", // 4
      "", // 5
      "", // 6
      "class Tray:", // 7
      "    @traced", // 8
      "    def save(self):", // 9
      "        return 1", // 10
      "", // 11
      "    def go(self):", // 12
      "        self.save()", // 13
      "", // 14
      "", // 15
      "class Rack:", // 16
      "    @traced", // 17
      "    def save(self):", // 18
      "        return 2", // 19
      "", // 20
      "    def go(self):", // 21
      "        self.save()", // 22
      "", // 23
      "", // 24
      "@traced", // 25
      "def seal():", // 26
      "    return 3", // 27
      "", // 28
      "", // 29
      "def use():", // 30
      "    seal()", // 31
      "",
    ].join("\n"),
  };
  const TRACED: RuntimeEdge["callee"] = ["shelf.py", 1, "traced"];
  const INNER: RuntimeEdge["callee"] = ["shelf.py", 2, "traced.<locals>.inner"];
  const answer = (edges: RuntimeEdge[]): RuntimeFile => ({ version: RUNTIME_VERSION, python: "3.12", command: [], tests: { passed: 1, failed: 0, errored: 0, skipped: 0 }, faults: 0, errors: [], edges });
  const explicit = (caller: RuntimeEdge["caller"], callee: RuntimeEdge["callee"], line: number): RuntimeEdge => ({ caller, callee, line, kind: "explicit", via: "call", count: 1 });
  const EDGES: RuntimeEdge[] = [
    // Applying `@traced` to each save and to seal resolves each decorator to traced.
    explicit(["shelf.py", 7, "Tray"], TRACED, 8),
    explicit(["shelf.py", 16, "Rack"], TRACED, 17),
    explicit(["shelf.py", 1, "<module>"], TRACED, 25),
    // Each `save()` and `seal()` reached traced's inner, which the runtime records calling both saves and seal, with no call stack.
    explicit(["shelf.py", 12, "Tray.go"], INNER, 13),
    explicit(["shelf.py", 21, "Rack.go"], INNER, 22),
    explicit(["shelf.py", 30, "use"], INNER, 31),
    explicit(INNER, ["shelf.py", 8, "Tray.save"], 3),
    explicit(INNER, ["shelf.py", 17, "Rack.save"], 3),
    explicit(INNER, ["shelf.py", 25, "seal"], 3),
  ];
  let fixture = { dir: "", commit: "" };
  beforeAll(() => {
    fixture = commitFixture("code-graph-benchmark-must-unsure-", SOURCES);
  });
  afterAll(() => rmSync(fixture.dir, { recursive: true, force: true }));

  const score = (edges: RuntimeEdge[]) => withGraph(fixture.dir, fixture.commit, {}, (db) => scoreRuntime(db, answer(edges), languageTexts(fixture.dir, fixture.commit, PYTHON_FILES)));

  test("the two saves, one name under one decorator in two classes, are right through traced's wrapper and unsure; seal, the only decorated def of its name, is right and not unsure", async () => {
    const got = await score(EDGES);
    // The three applications of `@traced` are right, and so are the two `self.save()` and `seal()`, through traced's wrapper.
    expect(got.must.asJudged).toEqual({ right: 6, contradicted: 0, unseen: 0 });
    expect(got.must.withMay).toEqual({ right: 3, rightByMay: 0, rightByConstructor: 0, rightThroughWrapper: 3, throughWrapperUnsure: 2, notJudged: { variable: 0, protocol: 0, abstract: 0, unnamedClass: 0 }, contradicted: 0, implicitConfirms: 0, unseen: 0 });
    expect(got.detail).toContain(
      "runtime must-edge precision, judged with may edges and without targets that cannot run: 3 right, 0 right by a may edge, 0 right by the class's own constructor, 3 right through its decorator's wrapper (2 of them where the runtime cannot tell the target from a same-named decorated def), 0 still contradicted (0 of them confirmed by an implicit call), 100.0% (6/6) right; 0 not judged, a target that is never what runs; 0 unseen, not judged",
    );
  });

  test("without the run call applying the decorator to Rack's save, Tray's save is the only decorated save: right and not unsure, and Rack's stays contradicted", async () => {
    const got = await score(EDGES.filter((e) => e.line !== 17));
    expect(got.must.withMay).toMatchObject({ rightThroughWrapper: 2, throughWrapperUnsure: 0, contradicted: 1 });
  });
});
