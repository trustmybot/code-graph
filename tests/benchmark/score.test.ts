// The benchmark's arithmetic (trustmybot/tmb#244), from the definitions of CODE_GRAPH.md's
// Benchmark section, on small hand-made inputs: what each score counts, that a stored score which
// falls fails, and that a strategy not built has no score rather than a zero.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  classifiedCallSites,
  ENFORCED,
  entry,
  acceptFallIssue,
  acceptFalls,
  carryAccepted,
  falls,
  fileRecall,
  format,
  functionRecall,
  KIND_NOT_MEASURED,
  type GraphCall,
  edgeRecall,
  resolvedCallSites,
  notBuilt,
  type GroundTruthCall,
  rises,
  type RelationNode,
  type RuntimeCall,
  runtimeEdgeRecall,
  runtimeRelationRecall,
  SCORE_NAMES,
  scoreOf,
  type Stored,
  typeRecall,
  type StrategyScores,
} from "./score.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

describe("the page's example", () => {
  // "A file has 10 call sites: 6 resolved, 3 to an external package, 1 unresolved. Recall is 6 of 7.
  // Classified call sites is 10 of 10."
  test("10 call sites, 6 resolved, 3 external, 1 unresolved: resolved call sites 6 of 7", () => {
    expect(resolvedCallSites({ resolved: 6, external: 3, unresolved: 1 })).toEqual({ n: 6, of: 7 });
  });

  test("the same 10 calls, each with a state in the function the ground truth finds them in: classified 10 of 10", () => {
    const groundTruth = new Map([["cart.ts:1-20", 10]]);
    const graph = new Map([["cart.ts:1-20", 10]]);
    expect(classifiedCallSites(groundTruth, graph)).toEqual({ n: 10, of: 10 });
  });
});

describe("classified call sites", () => {
  test("a call the graph holds under another function than the ground truth's is not classified", () => {
    const groundTruth = new Map([
      ["a.py:1-5", 3],
      ["a.py:7-9", 2],
    ]);
    // One call of 7-9 counted for 1-5 instead.
    const graph = new Map([
      ["a.py:1-5", 4],
      ["a.py:7-9", 1],
    ]);
    expect(classifiedCallSites(groundTruth, graph)).toEqual({ n: 4, of: 5 });
  });

  test("a call put outside the repo that the ground truth declares in it is not classified", () => {
    expect(classifiedCallSites(new Map([["a.ts:", 4]]), new Map([["a.ts:", 4]]), 1)).toEqual({ n: 3, of: 4 });
  });
});

describe("function recall", () => {
  test("of the ground truth's functions, the share the graph has, matched by file and lines; an extra one adds nothing", () => {
    const groundTruth = new Map([
      ["a.py", ["1-3", "5-9", "6-6"]],
      ["b.py", ["2-4"]],
    ]);
    const graph = new Map([
      ["a.py", ["1-3", "5-9", "11-12"]],
      ["c.py", ["1-1"]],
    ]);
    expect(functionRecall(groundTruth, graph)).toEqual({ n: 2, of: 4 });
  });
});

describe("file and type recall", () => {
  test("file recall: of the files the ground truth reads, those the graph has a file node for, by path; an extra file adds nothing", () => {
    expect(fileRecall(["a.ts", "b.ts", "c.ts"], new Set(["a.ts", "c.ts", "d.ts"]))).toEqual({ n: 2, of: 3, missed: ["b.ts"] });
  });

  test("file recall counts each path once, and of no files is a share of nothing", () => {
    expect(fileRecall(["a.ts", "a.ts"], new Set(["a.ts"]))).toEqual({ n: 1, of: 1, missed: [] });
    expect(format(fileRecall([], new Set(["a.ts"])))).toBe("none");
  });

  test("type recall: matched by file and lines one to one, so two types on the same lines need two nodes; the misses are named by file", () => {
    const groundTruth = new Map([
      ["a.ts", ["1-3", "1-3", "5-9"]],
      ["b.ts", ["2-4"]],
    ]);
    const graph = new Map([
      ["a.ts", ["1-3", "5-9", "11-12"]],
      ["c.ts", ["1-1"]],
    ]);
    expect(typeRecall(groundTruth, graph)).toEqual({
      n: 2,
      of: 4,
      missed: new Map([
        ["a.ts", ["1-3"]],
        ["b.ts", ["2-4"]],
      ]),
    });
  });
});

describe("edge recall", () => {
  /** A call's position, when a test does not say: its line's, the same for the call and its edge. */
  const POS_PER_LINE = 100;
  const call = (line: number, name: string, dst: string, start: number, end: number, cause: string, pos = line * POS_PER_LINE): GroundTruthCall => ({
    file: "use.ts",
    line,
    pos,
    names: [name],
    decls: [{ file: dst, spans: [{ start, end }] }],
    cause,
  });
  const edge = (line: number, name: string, dst: string, start: number, end: number, pos = line * POS_PER_LINE): GraphCall => ({ file: "use.ts", line, pos, name, dst, start, end });

  test("a ground truth edge counts as found when the graph resolves that call to a declaration the ground truth gives", () => {
    const groundTruth = [call(3, "total", "cart.ts", 1, 4, "a name called directly"), call(4, "tax", "cart.ts", 6, 8, "a receiver whose type is not written")];
    const r = edgeRecall(groundTruth, [edge(3, "total", "cart.ts", 1, 4)]);
    expect({ n: r.n, of: r.of }).toEqual({ n: 1, of: 2 });
    expect(r.misses).toEqual({ "a receiver whose type is not written": 1 });
  });

  test("an edge to another declaration than the ground truth's is no find", () => {
    const r = edgeRecall([call(3, "total", "cart.ts", 1, 4, "a name called directly")], [edge(3, "total", "report.ts", 1, 4)]);
    expect({ n: r.n, of: r.of }).toEqual({ n: 0, of: 1 });
  });

  test("one edge of the graph finds one call, not two calls of the same name on its line", () => {
    const twice = [call(3, "total", "cart.ts", 1, 4, "a name called directly"), call(3, "total", "cart.ts", 1, 4, "a name called directly")];
    const r = edgeRecall(twice, [edge(3, "total", "cart.ts", 1, 4)]);
    expect({ n: r.n, of: r.of }).toEqual({ n: 1, of: 2 });
  });

  test("a call recorded by the name an import declares it as is found", () => {
    const renamed: GroundTruthCall = { file: "use.ts", line: 3, pos: 3 * POS_PER_LINE, names: ["sum", "total"], decls: [{ file: "cart.ts", spans: [{ start: 1, end: 4 }] }], cause: "x" };
    expect(edgeRecall([renamed], [edge(3, "total", "cart.ts", 2, 2)]).n).toBe(1);
  });

  test("a call is identified by its position: an edge on its line at another position is no find", () => {
    const r = edgeRecall([call(3, "total", "cart.ts", 1, 4, "x", 304)], [edge(3, "total", "cart.ts", 1, 4, 320)]);
    expect(r.n).toBe(0);
  });

  test("two calls of one name on one line are each found only by the edge at their own position", () => {
    const two = [call(3, "open", "kettle.ts", 1, 4, "x", 309), call(3, "open", "lamp.ts", 1, 4, "x", 323)];
    expect(edgeRecall(two, [edge(3, "open", "kettle.ts", 1, 4, 309), edge(3, "open", "lamp.ts", 1, 4, 323)]).n).toBe(2);
    expect(edgeRecall(two, [edge(3, "open", "lamp.ts", 1, 4, 309), edge(3, "open", "kettle.ts", 1, 4, 323)]).n).toBe(0);
  });
});

const scored = (n: number, of: number): StrategyScores => ({
  fileRecall: { n: of, of },
  typeRecall: { n: of, of },
  functionRecall: { n: of, of },
  edgePrecision: { n: of, of },
  resolvedCallSites: { n, of },
  edgeRecall: { n, of },
  classifiedCallSites: { n: of, of },
  falseNegativesByCause: {},
});
const NOT_BUILT = "not built (a reason)";
const stored = (a: StrategyScores): Stored => ({ command: "test", entries: [entry({ repo: "r", language: "typescript", commit: "c", groundTruth: "ref" }, { nameBased: a, typeBased: notBuilt(NOT_BUILT) })] });

describe("runtime recall per relation", () => {
  // "`checkout` calls `Cart.total` at three lines, and a callback inside `checkout` calls it once
  // more. That is four call sites, one relation between named symbols, and one file pair."
  const CHECKOUT = 1;
  const CALLBACK = 2;
  const TOTAL = 10;
  const nodes = new Map<number, RelationNode>([
    [CHECKOUT, { symbol: CHECKOUT, file: "checkout.ts" }],
    [CALLBACK, { symbol: CHECKOUT, file: "checkout.ts" }],
    [TOTAL, { symbol: TOTAL, file: "cart.ts" }],
  ]);
  const fourSites: RuntimeCall[] = [
    { caller: CHECKOUT, line: 3, callees: [TOTAL] },
    { caller: CHECKOUT, line: 4, callees: [TOTAL] },
    { caller: CHECKOUT, line: 5, callees: [TOTAL] },
    { caller: CALLBACK, line: 7, callees: [TOTAL] },
  ];

  test("the page's example: four call sites are one relation between named symbols and one file pair, found by the graph's one call site", () => {
    const graph = [{ src: CALLBACK, line: 7, dst: TOTAL }];
    expect(runtimeRelationRecall(fourSites, graph, nodes)).toEqual({ symbols: { n: 1, of: 1 }, filePairs: { n: 1, of: 1 } });
    // Per call site, the same graph finds one of the four: that score stays as it was.
    expect(runtimeEdgeRecall(fourSites, graph)).toEqual({ n: 1, of: 4, unmapped: {}, otherLine: 0 });
  });

  test("a relation the graph has no link of is missed at both levels", () => {
    expect(runtimeRelationRecall(fourSites, [], nodes)).toEqual({ symbols: { n: 0, of: 1 }, filePairs: { n: 0, of: 1 } });
  });

  test("a link to another symbol in the same file finds the file pair and not the relation", () => {
    const other = new Map(nodes).set(11, { symbol: 11, file: "cart.ts" });
    expect(runtimeRelationRecall(fourSites, [{ src: CHECKOUT, line: 3, dst: 11 }], other)).toEqual({ symbols: { n: 0, of: 1 }, filePairs: { n: 1, of: 1 } });
  });

  test("a call with several callees is one relation per callee", () => {
    const withInit = new Map(nodes).set(12, { symbol: 12, file: "cart.ts" });
    const construct: RuntimeCall[] = [{ caller: CHECKOUT, line: 3, callees: [12, TOTAL] }];
    expect(runtimeRelationRecall(construct, [{ src: CHECKOUT, line: 3, dst: TOTAL }], withInit)).toEqual({ symbols: { n: 1, of: 2 }, filePairs: { n: 1, of: 1 } });
  });

  test("a symbol calling itself after roll-up, and a file calling itself, are left out; an unmapped call is not scored", () => {
    const local: RuntimeCall[] = [{ caller: CHECKOUT, line: 6, callees: [CALLBACK] }, { unmapped: "no node starts on its line" }];
    expect(runtimeRelationRecall(local, [], nodes)).toEqual({ symbols: { n: 0, of: 0 }, filePairs: { n: 0, of: 0 } });
    const sameFile = new Map(nodes).set(3, { symbol: 3, file: "checkout.ts" });
    expect(runtimeRelationRecall([{ caller: CHECKOUT, line: 6, callees: [3] }], [{ src: CALLBACK, line: 9, dst: 3 }], sameFile)).toEqual({ symbols: { n: 1, of: 1 }, filePairs: { n: 0, of: 0 } });
  });

  test("the relation scores are shown, not enforced", () => {
    expect(SCORE_NAMES).toContain("runtimeSymbolRecall");
    expect(SCORE_NAMES).toContain("runtimeFilePairRecall");
    expect(ENFORCED).not.toContain("runtimeSymbolRecall");
    expect(ENFORCED).not.toContain("runtimeFilePairRecall");
  });
});

describe("a fall fails", () => {
  test("a score lower than the stored one is a fall, named by repo, strategy and score", () => {
    const f = falls(stored(scored(6, 7)), stored(scored(5, 7)));
    expect(f).toEqual([expect.stringContaining("r typescript nameBased edgeRecall")]);
  });

  // "Edge recall is scored against the ground truth": resolved call sites is shown, never enforced.
  test("resolved call sites may fall; edge recall may not", () => {
    const byState = scored(6, 7);
    byState.resolvedCallSites = { n: 1, of: 7 };
    expect(falls(stored(scored(6, 7)), stored(byState))).toEqual([]);
    byState.resolvedCallSites = { notScored: "not judged" };
    expect(falls(stored(scored(6, 7)), stored(byState))).toEqual([]);
    expect(ENFORCED).toEqual(["fileRecall", "typeRecall", "functionRecall", "edgePrecision", "edgeRecall", "classifiedCallSites"]);
  });

  test("every enforced score that falls is named", () => {
    const low: StrategyScores = { fileRecall: { n: 1, of: 2 }, typeRecall: { n: 1, of: 2 }, functionRecall: { n: 1, of: 2 }, edgePrecision: { n: 1, of: 2 }, resolvedCallSites: { n: 1, of: 2 }, edgeRecall: { n: 1, of: 2 }, classifiedCallSites: { n: 1, of: 2 }, falseNegativesByCause: {} };
    const f = falls(stored(scored(2, 2)), stored(low)).join("\n");
    for (const name of ENFORCED) expect(f).toContain(`nameBased ${name}:`);
    expect(f).not.toContain("resolvedCallSites");
  });

  test("the same share over other counts is no fall; a higher one is a rise", () => {
    expect(falls(stored(scored(6, 7)), stored(scored(12, 14)))).toEqual([]);
    expect(rises(stored(scored(6, 7)), stored(scored(12, 14)))).toEqual([]);
    expect(falls(stored(scored(6, 7)), stored(scored(7, 7)))).toEqual([]);
    expect(rises(stored(scored(6, 7)), stored(scored(7, 7)))).toHaveLength(2);
  });

  test("a stored score that is no longer scored, or a stored repo that is no longer measured, is a fall", () => {
    const gone = scored(6, 7);
    gone.edgeRecall = { notScored: "not judged" };
    expect(falls(stored(scored(6, 7)), stored(gone))).toEqual([expect.stringContaining("edgeRecall")]);
    expect(falls(stored(scored(6, 7)), { command: "test", entries: [] })).toEqual([expect.stringContaining("no longer measured")]);
  });
});

// A language's ground truth has a version, stored with the scores. When the ground truth changes, its
// version is raised, and the run is a new baseline for that language when no score misses more
// than before: a score's misses are `of - n`, for edge precision the wrong edges. With the same
// version, a lower share is a fall, as above.
describe("a new ground truth version is a new baseline when no miss rose", () => {
  const versioned = (a: StrategyScores, typescript: number): Stored => ({ ...stored(a), groundTruthVersions: { typescript } });
  const missing = (n: number, of: number, right = { n: of, of }): StrategyScores => ({ ...scored(n, of), edgePrecision: right });

  test("the version changed and no score misses more: the run is accepted, though a share is lower", () => {
    // 6 of 7 misses 1; 5 of 6 misses 1, a lower share over a smaller ground truth.
    expect(falls(versioned(scored(6, 7), 1), versioned(scored(5, 6), 2))).toEqual([]);
    expect(falls(versioned(scored(6, 7), 1), versioned(scored(9, 9), 2))).toEqual([]);
  });

  test("the version changed and a score misses more: the run is refused, naming the score", () => {
    expect(falls(versioned(scored(6, 7), 1), versioned(scored(5, 7), 2))).toEqual([expect.stringContaining("r typescript nameBased edgeRecall")]);
    // Edge precision misses its wrong edges: none before, one now.
    expect(falls(versioned(missing(6, 7), 1), versioned(missing(6, 7, { n: 3, of: 4 }), 2))).toEqual([expect.stringContaining("nameBased edgePrecision")]);
  });

  test("the same version: a lower share is a fall, as strict as without versions", () => {
    expect(falls(versioned(scored(6, 7), 2), versioned(scored(5, 6), 2))).toEqual([expect.stringContaining("nameBased edgeRecall")]);
    expect(falls(versioned(scored(6, 7), 2), versioned(scored(12, 14), 2))).toEqual([]);
  });

  test("stored scores with no version are at the first version", () => {
    expect(falls(stored(scored(6, 7)), versioned(scored(5, 6), 1))).toEqual([expect.stringContaining("nameBased edgeRecall")]);
    expect(falls(stored(scored(6, 7)), versioned(scored(5, 6), 2))).toEqual([]);
  });

  test("a version raised for one language leaves the other's scores as strict", () => {
    const both = (ts: number, py: StrategyScores, version: number): Stored => ({
      command: "test",
      groundTruthVersions: { typescript: version, python: 1 },
      entries: [entry({ repo: "t", language: "typescript", commit: "c", groundTruth: "ref" }, { nameBased: scored(ts, 7), typeBased: notBuilt(NOT_BUILT) }), entry({ repo: "p", language: "python", commit: "c", groundTruth: "ref" }, { nameBased: py, typeBased: notBuilt(NOT_BUILT) })],
    });
    expect(falls(both(6, scored(6, 7), 1), both(6, scored(5, 6), 2))).toEqual([expect.stringContaining("p python nameBased edgeRecall")]);
  });
});

describe("file and type recall fail when they fall, the same as function recall", () => {
  const withKinds = (files: number, types: number): StrategyScores => ({ ...scored(6, 7), fileRecall: { n: files, of: 10 }, typeRecall: { n: types, of: 20 } });
  /** The scores of a language whose measure builds no file or type score. */
  const functionsOnly = (): StrategyScores => {
    const { fileRecall: _files, typeRecall: _types, ...rest } = scored(6, 7);
    return rest;
  };

  test("a lower file or type score is a fall, named by repo, strategy and score", () => {
    expect(falls(stored(withKinds(10, 20)), stored(withKinds(9, 20)))).toEqual([expect.stringContaining("r typescript nameBased fileRecall")]);
    expect(falls(stored(withKinds(10, 20)), stored(withKinds(10, 19)))).toEqual([expect.stringContaining("r typescript nameBased typeRecall")]);
  });

  test("a stored file or type score that the run no longer measures is a fall", () => {
    expect(falls(stored(withKinds(10, 20)), stored(functionsOnly()))).toEqual([
      expect.stringContaining(`nameBased fileRecall: was 100.0% (10/10), now ${KIND_NOT_MEASURED}`),
      expect.stringContaining(`nameBased typeRecall: was 100.0% (20/20), now ${KIND_NOT_MEASURED}`),
    ]);
  });

  test("a language whose measure does not build a kind has no score for it, not a zero: it neither falls nor rises until measured, then it only rises", () => {
    const none = stored(functionsOnly());
    expect(scoreOf(none.entries[0]!.strategies.nameBased, "typeRecall")).toEqual({ notScored: KIND_NOT_MEASURED });
    expect(falls(none, none)).toEqual([]);
    expect(rises(none, none)).toEqual([]);
    expect(falls(none, stored(withKinds(9, 18)))).toEqual([]);
    expect(rises(none, stored(withKinds(9, 18)))).toEqual([expect.stringContaining("nameBased fileRecall: now 90.0% (9/10)"), expect.stringContaining("nameBased typeRecall: now 90.0% (18/20)")]);
  });
});

describe("type-based resolution is not built, not zero", () => {
  test("every score of type-based resolution says it is not built, and none is a number", () => {
    const e = entry({ repo: "r", language: "python", commit: "c", groundTruth: "ref" }, { nameBased: scored(1, 2), typeBased: notBuilt(NOT_BUILT) });
    for (const name of SCORE_NAMES) {
      expect(e.strategies.typeBased[name]).toEqual({ notScored: NOT_BUILT });
      expect(format(scoreOf(e.strategies.typeBased, name))).toBe(NOT_BUILT);
    }
    expect(e.strategies.typeBased.falseNegativesByCause).toEqual({ notScored: NOT_BUILT });
  });

  test("a strategy not built neither falls nor rises; built later, it only rises", () => {
    const before = stored(scored(1, 2));
    expect(falls(before, before)).toEqual([]);
    const later = stored(scored(1, 2));
    later.entries[0]!.strategies.typeBased = scored(0, 2);
    expect(falls(before, later)).toEqual([]);
  });

  test("a share of nothing reads as none, not as zero", () => {
    expect(format({ n: 0, of: 0 })).toBe("none");
    expect(format({ n: 6, of: 7 })).toBe("85.7% (6/7)");
    expect(format({ n: 6, of: 7, note: "a note" })).toBe("85.7% (6/7), a note");
  });
});

// "A fix that removes edges that were wrong can lower edge recall. Then the new score is recorded
// with the issue that removed them, and edge precision must still be 100%." `--write --accept-fall
// <issue>` records it; scores.json is never edited by hand.
describe("a fall in edge recall is accepted with the issue that caused it", () => {
  const rightAt = (n: number, of: number, right: { n: number; of: number }): StrategyScores => ({ ...scored(n, of), edgePrecision: right });

  test("the fallen score is stored with the issue and the score it fell from", () => {
    const accepted = acceptFalls(stored(scored(6, 7)), stored(scored(5, 7)), 42);
    if (!("stored" in accepted)) throw new Error(accepted.refused.join("\n"));
    const a = accepted.stored.entries[0]?.strategies.nameBased;
    expect(a?.edgeRecall).toEqual({ n: 5, of: 7, fallAccepted: { issue: 42, was: { n: 6, of: 7 } } });
    expect(accepted.accepted).toEqual([expect.stringContaining("r typescript nameBased edgeRecall")]);
  });

  test("the check then passes on the recorded score", () => {
    const accepted = acceptFalls(stored(scored(6, 7)), stored(scored(5, 7)), 42);
    if (!("stored" in accepted)) throw new Error(accepted.refused.join("\n"));
    expect(falls(accepted.stored, stored(scored(5, 7)))).toEqual([]);
    expect(falls(accepted.stored, stored(scored(4, 7)))).toEqual([expect.stringContaining("edgeRecall")]);
  });

  test("refused unless edge precision is 100% for that resolution and repo", () => {
    const wrong = acceptFalls(stored(rightAt(6, 7, { n: 6, of: 7 })), stored(rightAt(5, 7, { n: 6, of: 7 })), 42);
    expect(wrong).toEqual({ refused: [expect.stringContaining("r typescript nameBased edgePrecision")] });
    const unjudged = rightAt(5, 7, { n: 0, of: 0 });
    expect(acceptFalls(stored(scored(6, 7)), stored(unjudged), 42)).toEqual({ refused: expect.arrayContaining([expect.stringContaining("edgePrecision is none, not 100%")]) });
  });

  test("only edge recall can be accepted: a fall in another score is refused", () => {
    for (const name of ["functionRecall", "edgePrecision", "classifiedCallSites"] as const) {
      const low = scored(7, 7);
      low[name] = { n: 6, of: 7 };
      const r = acceptFalls(stored(scored(7, 7)), stored(low), 42);
      expect(r).toEqual({ refused: expect.arrayContaining([expect.stringContaining(`nameBased ${name}`)]) });
    }
    expect(acceptFalls(stored(scored(6, 7)), { command: "test", entries: [] }, 42)).toEqual({ refused: [expect.stringContaining("no longer measured")] });
  });

  test("a score that did not fall is stored as measured", () => {
    const rose = scored(7, 7);
    const accepted = acceptFalls(stored(scored(6, 7)), stored(rose), 42);
    if (!("stored" in accepted)) throw new Error(accepted.refused.join("\n"));
    expect(accepted.stored.entries[0]?.strategies.nameBased.edgeRecall).toEqual({ n: 7, of: 7 });
    expect(accepted.accepted).toEqual([]);
  });

  test("a later write keeps the record while the score is unchanged, and drops it once the score moves", () => {
    const accepted = acceptFalls(stored(scored(6, 7)), stored(scored(5, 7)), 42);
    if (!("stored" in accepted)) throw new Error(accepted.refused.join("\n"));
    const same = carryAccepted(accepted.stored, stored(scored(5, 7)));
    expect(same.entries[0]?.strategies.nameBased.edgeRecall).toEqual({ n: 5, of: 7, fallAccepted: { issue: 42, was: { n: 6, of: 7 } } });
    const moved = carryAccepted(accepted.stored, stored(scored(6, 7)));
    expect(moved.entries[0]?.strategies.nameBased.edgeRecall).toEqual({ n: 6, of: 7 });
  });

  test("--accept-fall takes the issue number and is given with --write", () => {
    expect(acceptFallIssue(["--write"])).toBeNull();
    expect(acceptFallIssue(["--write", "--accept-fall", "364"])).toBe(364);
    expect(acceptFallIssue(["--write", "--accept-fall"])).toEqual({ error: expect.stringContaining("issue number") });
    expect(acceptFallIssue(["--write", "--accept-fall", "#364"])).toEqual({ error: expect.stringContaining("issue number") });
    expect(acceptFallIssue(["--check", "--accept-fall", "364"])).toEqual({ error: expect.stringContaining("--write") });
  });

  test("the printed score names the issue", () => {
    expect(format({ n: 5, of: 7, fallAccepted: { issue: 42, was: { n: 6, of: 7 } } })).toContain("#42");
  });
});
