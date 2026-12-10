// The benchmark's scores and their arithmetic (trustmybot/tmb#244), as CODE_GRAPH.md's Benchmark
// section defines them. Nothing here reads a repo: the measures in typescript.ts, python.ts, go.ts, java.ts and c.ts
// count, and this file turns counts into shares and compares a run with the stored one.
import { surplus } from "../../src/languages/typescript/coverage.ts";

/** A share: n of `of`. Kept as counts, so two shares compare exactly. `note` says what a reader must know to read it. */
export type Ratio = { n: number; of: number; note?: string; fallAccepted?: FallAccepted };
/** A fall in edge recall accepted by `--write --accept-fall <issue>`: the issue that caused it and the score it fell from. */
export type FallAccepted = { issue: number; was: { n: number; of: number } };
/** A score that has no value, and why: never a zero. */
export type NotScored = { notScored: string };
export type Score = Ratio | NotScored;

/**
 * The scores: node recall by label (file, type and function recall), edge precision, edge recall three ways
 * (from the call states, against the ground truth, and against the calls seen while the repo's own
 * tests run), the runtime calls rolled up to relations between named symbols and between files, and
 * classified call sites.
 */
export const SCORE_NAMES = ["fileRecall", "typeRecall", "functionRecall", "edgePrecision", "resolvedCallSites", "edgeRecall", "runtimeEdgeRecall", "runtimeSymbolRecall", "runtimeFilePairRecall", "classifiedCallSites"] as const;
export type ScoreName = (typeof SCORE_NAMES)[number];

/**
 * The scores that may not fall. Edge recall is scored against the ground truth (CODE_GRAPH.md,
 * Benchmark); resolved call sites is shown beside it and never enforced, because
 * some unresolved calls reach outside the repo. Runtime edge recall, per call site and per relation, is
 * shown, not yet enforced.
 */
const SHOWN: readonly ScoreName[] = ["resolvedCallSites", "runtimeEdgeRecall", "runtimeSymbolRecall", "runtimeFilePairRecall"];
export const ENFORCED: readonly ScoreName[] = SCORE_NAMES.filter((name) => !SHOWN.includes(name));

/** The false negatives against the ground truth, counted by the kind of code that hides them. */
export type Causes = Record<string, number>;

/**
 * The node labels a language's measure may not score yet (CODE_GRAPH.md, Benchmark: files and
 * types join language by language). A strategy whose measure does not build a kind has no score for it,
 * never a zero: the score is absent, and read as not scored ({@link scoreOf}).
 */
export const KIND_SCORES = ["fileRecall", "typeRecall"] as const;
/** The scores only some languages' measures have: the kinds above, and recall against the calls seen at runtime (Python's alone). */
type OptionalScore = (typeof KIND_SCORES)[number] | "runtimeEdgeRecall" | "runtimeSymbolRecall" | "runtimeFilePairRecall";

export type StrategyScores = Record<Exclude<ScoreName, OptionalScore>, Score> &
  Partial<Record<OptionalScore, Score>> & { falseNegativesByCause: Causes | NotScored; runtimeUnmappedByCause?: Causes | NotScored };

/** Why a kind a language's measure does not build has no score. */
export const KIND_NOT_MEASURED = "not measured for this language";

/** One score of a strategy: a kind its measure does not build reads as not scored. */
export function scoreOf(scores: StrategyScores, name: ScoreName): Score {
  return scores[name] ?? { notScored: KIND_NOT_MEASURED };
}

export const STRATEGIES = ["nameBased", "typeBased"] as const;
export type Strategy = (typeof STRATEGIES)[number];

export type Language = "typescript" | "python" | "go" | "java" | "rust" | "c" | "cpp";

/** One repo's scores: the commit measured, the ground truth used, and one set per resolution. */
export type Entry = { repo: string; language: Language; commit: string; groundTruth: string; strategies: Record<Strategy, StrategyScores> };

/**
 * The version of each language's ground truth: raised when the ground truth changes what it counts, so
 * the scores stored before were measured against another ground truth.
 */
export type GroundTruthVersions = Partial<Record<Language, number>>;

/** The version of a language's ground truth that stored scores with no version were measured against. */
export const FIRST_GROUND_TRUTH_VERSION = 1;

/**
 * The stored file: the command that alone writes it, each language's ground truth version, and one
 * entry per repo and language.
 */
export type Stored = { command: string; groundTruthVersions?: GroundTruthVersions; entries: Entry[] };

const versionOf = (s: Stored, language: Language): number => s.groundTruthVersions?.[language] ?? FIRST_GROUND_TRUTH_VERSION;

/** What a score misses: the ground truth's items it does not have; for edge precision, the wrong edges. */
const missesOf = (r: Ratio): number => r.of - r.n;

export const isRatio = (s: Score | Causes | NotScored): s is Ratio => "n" in s && "of" in s && typeof s.n === "number";
export const isNotScored = (s: Score | Causes | NotScored): s is NotScored => "notScored" in s;

/** Every score of a strategy that is not built, with why. */
export function notBuilt(why: string): StrategyScores {
  const none = { notScored: why };
  return { ...(Object.fromEntries(SCORE_NAMES.map((name) => [name, none])) as Record<ScoreName, Score>), falseNegativesByCause: none } as StrategyScores;
}

/** One repo's entry, with each strategy's scores. */
export function entry(of: Omit<Entry, "strategies">, strategies: Record<Strategy, StrategyScores>): Entry {
  return { ...of, strategies };
}

/** Resolved call sites: resolved of resolved plus unresolved. A call outside the repo can never resolve, so it is left out. */
export function resolvedCallSites(states: { resolved: number; external: number; unresolved: number }): Ratio {
  return { n: states.resolved, of: states.resolved + states.unresolved };
}

/**
 * Classified call sites: of the calls the ground truth finds in each function (or outside every
 * function, for the file), those the graph holds a state for in the same place, less the calls it
 * puts outside the repo that the ground truth declares in it.
 */
export function classifiedCallSites(groundTruth: ReadonlyMap<string, number>, graph: ReadonlyMap<string, number>, externalWrong = 0): Ratio {
  let n = 0;
  let of = 0;
  for (const [where, calls] of groundTruth) {
    of += calls;
    n += Math.min(calls, graph.get(where) ?? 0);
  }
  return { n: Math.max(0, n - externalWrong), of };
}

/** Of the ground truth's symbols, by file and `start-end` lines, those the graph has, matched one to one; and the ones it misses, by file. */
function foundByLines(groundTruth: ReadonlyMap<string, readonly string[]>, graph: ReadonlyMap<string, readonly string[]>): Ratio & { missed: Map<string, string[]> } {
  let n = 0;
  let of = 0;
  const missed = new Map<string, string[]>();
  for (const [file, want] of groundTruth) {
    const lost = surplus(want, graph.get(file) ?? []);
    of += want.length;
    n += want.length - lost.length;
    if (lost.length > 0) missed.set(file, lost);
  }
  return { n, of, missed };
}

/** Function recall: of the ground truth's functions, by file and lines, the share the graph has. */
export function functionRecall(groundTruth: ReadonlyMap<string, readonly string[]>, graph: ReadonlyMap<string, readonly string[]>): Ratio {
  const { n, of } = foundByLines(groundTruth, graph);
  return { n, of };
}

/** Type recall: of the ground truth's types, by file and lines, the share the graph has, matched one to one; and the ones it misses, by file. */
export function typeRecall(groundTruth: ReadonlyMap<string, readonly string[]>, graph: ReadonlyMap<string, readonly string[]>): Ratio & { missed: Map<string, string[]> } {
  return foundByLines(groundTruth, graph);
}

/** File recall: of the files the ground truth reads, by path, the share the graph has a file node for; and the ones it misses. */
export function fileRecall(groundTruth: Iterable<string>, graph: ReadonlySet<string>): Ratio & { missed: string[] } {
  const want = new Set(groundTruth);
  const missed = [...want].filter((file) => !graph.has(file)).sort();
  return { n: want.size - missed.length, of: want.size, missed };
}

type Span = { start: number; end: number };

/** A call the ground truth declares in the repo: where it is, the names the graph may record it by, its declarations, and the kind of code it is. */
export type GroundTruthCall = { file: string; line: number; pos: number; names: string[]; decls: { file: string; spans: Span[] }[]; cause: string };
/** A call the graph resolves: its line and its position (where the name it calls is written), the name it records, and the declaration it resolves to. */
export type GraphCall = { file: string; line: number; pos: number; name: string; dst: string; start: number; end: number };

/**
 * Edge recall: of the calls the ground truth declares in the repo, the share
 * the graph resolves to one of those declarations. A call is identified by its position in the file
 * (CODE_GRAPH.md, "Name-based and type-based resolution"): an edge finds the ground truth's call at its file and
 * position, by one of the names the call may be recorded by, and finds one call at most. The
 * calls not found are counted by cause.
 */
export function edgeRecall(groundTruth: readonly GroundTruthCall[], graph: readonly GraphCall[]): Ratio & { misses: Causes; missed: GroundTruthCall[] } {
  const place = (file: string, pos: number, name: string) => `${file}:${pos}:${name}`;
  const byPlace = new Map<string, GraphCall[]>();
  for (const g of graph) {
    const key = place(g.file, g.pos, g.name);
    byPlace.set(key, [...(byPlace.get(key) ?? []), g]);
  }
  const used = new Set<GraphCall>();
  const misses: Causes = {};
  const missed: GroundTruthCall[] = [];
  let n = 0;
  for (const call of groundTruth) {
    const overlaps = (g: GraphCall) => call.decls.some((d) => d.file === g.dst && d.spans.some((s) => s.start <= g.end && s.end >= g.start));
    let hit: GraphCall | undefined;
    for (const name of call.names) {
      hit = (byPlace.get(place(call.file, call.pos, name)) ?? []).find((g) => !used.has(g) && overlaps(g));
      if (hit !== undefined) break;
    }
    if (hit !== undefined) {
      used.add(hit);
      n++;
    } else {
      misses[call.cause] = (misses[call.cause] ?? 0) + 1;
      missed.push(call);
    }
  }
  return { n, of: groundTruth.length, misses: sortCauses(misses), missed };
}

/**
 * A call seen while the repo's tests ran, explicit, mapped to the graph: the node of the code that
 * made it, its line, and the nodes it may be recorded to (the function started, and for a
 * construction the class constructed); for a call that spans lines, its first and last; or why it
 * maps to no node.
 */
export type RuntimeCall = { caller: number; line: number; callees: readonly number[]; lines?: readonly [first: number, last: number] } | { unmapped: string };
/** A resolved call of the graph: the node that owns it, its line, and the node it resolves to. */
export type GraphLink = { src: number; line: number; dst: number };

/**
 * Runtime edge recall: of the explicit calls seen at runtime that map to the graph's nodes, each
 * counted once, the share the graph also has, an edge from the same node to one of the nodes the
 * call may be recorded to, at the same line or, for a call that spans lines, at any line of its own
 * span: Python places a method call at its attribute's line, the graph at the call's first line.
 * Every call seen at runtime is real, so a miss is a call the graph lacks. The calls that map to no
 * node are not scored, and are counted by cause; `otherLine` counts the misses whose two nodes the
 * graph links at another line.
 *
 * With `around`, which maps a callee nested in a function to the nearest named symbol around it, an
 * edge to that named symbol recalls the call too, as {@link runtimeRelationRecall} rolls a nested
 * callee up (CODE_GRAPH.md, "Granularity"); the calls counted stay the same, and `rolledUp` counts
 * those recalled only so, so the score without the roll-up is `n - rolledUp`.
 */
export function runtimeEdgeRecall(calls: readonly RuntimeCall[], graph: readonly GraphLink[], around?: ReadonlyMap<number, number>): Ratio & { unmapped: Causes; otherLine: number; rolledUp?: number } {
  const at = new Set(graph.map((g) => `${g.src}:${g.line}:${g.dst}`));
  const pairs = new Map<string, number[]>();
  for (const g of graph) pairs.set(`${g.src}:${g.dst}`, [...(pairs.get(`${g.src}:${g.dst}`) ?? []), g.line]);
  const unmapped: Causes = {};
  const seen = new Set<string>();
  let n = 0;
  let otherLine = 0;
  let rolledUp = 0;
  for (const c of calls) {
    if ("unmapped" in c) {
      unmapped[c.unmapped] = (unmapped[c.unmapped] ?? 0) + 1;
      continue;
    }
    const key = `${c.caller}:${c.line}:${[...c.callees].sort((a, b) => a - b).join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [first, last] = c.lines ?? [c.line, c.line];
    const linked = (dst: number) => at.has(`${c.caller}:${c.line}:${dst}`) || (pairs.get(`${c.caller}:${dst}`) ?? []).some((line) => line >= first && line <= last);
    const rolled = c.callees.flatMap((dst) => (around?.has(dst) === true ? [around.get(dst)!] : []));
    if (c.callees.some(linked)) n++;
    else if (rolled.some(linked)) {
      n++;
      rolledUp++;
    } else if ([...c.callees, ...rolled].some((dst) => pairs.has(`${c.caller}:${dst}`))) otherLine++;
  }
  return { n, of: seen.size, unmapped: sortCauses(unmapped), otherLine, ...(around === undefined ? {} : { rolledUp }) };
}

/** Where a node counts for relations: the named symbol that holds it, after roll-up, and its file. */
export type RelationNode = { symbol: number; file: string };

/**
 * Runtime recall per relation (CODE_GRAPH.md, "The graph's own scores": an edge is scored as a
 * relation, not as a call site), rolled up from the same mapped calls and graph links as
 * {@link runtimeEdgeRecall}. At the named-symbol level, one relation per pair of caller and callee,
 * each the named symbol that holds it; at the file-pair level, one relation per pair of their files.
 * A call with several callees gives one relation per callee. A relation is recalled when the graph
 * links it at any call site. A relation of a symbol with itself, or of a file with itself, is left
 * out: a thing does not depend on itself. A node `nodes` does not hold counts as its own symbol, in
 * a file of its own.
 */
export function runtimeRelationRecall(calls: readonly RuntimeCall[], graph: readonly GraphLink[], nodes: ReadonlyMap<number, RelationNode>): { symbols: Ratio; filePairs: Ratio } {
  const of = (id: number): RelationNode => nodes.get(id) ?? { symbol: id, file: `node ${id}` };
  const linkedSymbols = new Set<string>();
  const linkedFiles = new Set<string>();
  for (const g of graph) {
    const [src, dst] = [of(g.src), of(g.dst)];
    linkedSymbols.add(`${src.symbol}>${dst.symbol}`);
    linkedFiles.add(JSON.stringify([src.file, dst.file]));
  }
  const symbols = new Set<string>();
  const files = new Set<string>();
  for (const c of calls) {
    if ("unmapped" in c) continue;
    const caller = of(c.caller);
    for (const id of c.callees) {
      const callee = of(id);
      if (caller.symbol !== callee.symbol) symbols.add(`${caller.symbol}>${callee.symbol}`);
      if (caller.file !== callee.file) files.add(JSON.stringify([caller.file, callee.file]));
    }
  }
  const found = (wanted: ReadonlySet<string>, linked: ReadonlySet<string>): Ratio => ({ n: [...wanted].filter((r) => linked.has(r)).length, of: wanted.size });
  return { symbols: found(symbols, linkedSymbols), filePairs: found(files, linkedFiles) };
}

/** Causes, largest first, so the next fix is chosen by size. */
export function sortCauses(causes: Causes): Causes {
  return Object.fromEntries(Object.entries(causes).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)));
}

/** A score for a reader: a share with its counts, "none" for a share of nothing, else why it has no value. */
export function format(s: Score): string {
  if (!isRatio(s)) return s.notScored;
  if (s.of === 0) return "none";
  const accepted = s.fallAccepted === undefined ? "" : `, a fall from ${s.fallAccepted.was.n}/${s.fallAccepted.was.of} accepted in #${s.fallAccepted.issue}`;
  return `${((s.n / s.of) * 100).toFixed(1)}% (${s.n}/${s.of})${s.note === undefined ? "" : `, ${s.note}`}${accepted}`;
}

/** -1, 0 or 1 as share a is below, equal to or above share b, compared exactly. */
function compare(a: Ratio, b: Ratio): number {
  const left = a.n * b.of;
  const right = b.n * a.of;
  return left < right ? -1 : left > right ? 1 : 0;
}

const keyOf = (e: Entry) => `${e.repo} ${e.language}`;

/** Each pair of stored and current scores, for the named scores, with whether the language's ground truth version changed. */
type Pair = { key: string; strategy: Strategy; name: ScoreName; where: string; before: Score; after: Score | undefined; newGroundTruth: boolean };
function pairs(stored: Stored, now: Stored, names: readonly ScoreName[]): Pair[] {
  const current = new Map(now.entries.map((e) => [keyOf(e), e]));
  const out: Pair[] = [];
  for (const e of stored.entries) {
    const c = current.get(keyOf(e));
    const newGroundTruth = versionOf(stored, e.language) !== versionOf(now, e.language);
    for (const strategy of STRATEGIES) for (const name of names) out.push({ key: keyOf(e), strategy, name, where: `${keyOf(e)} ${strategy} ${name}`, before: scoreOf(e.strategies[strategy], name), after: c === undefined ? undefined : scoreOf(c.strategies[strategy], name), newGroundTruth });
  }
  return out;
}

type Fall = { text: string; key?: string; strategy?: Strategy; name?: ScoreName; before?: Ratio };

/** Each enforced stored score the current run is below, with where it is; see `falls`. */
function fallsOf(stored: Stored, now: Stored): Fall[] {
  const current = new Set(now.entries.map(keyOf));
  const out: Fall[] = stored.entries.filter((e) => !current.has(keyOf(e))).map((e) => ({ text: `${keyOf(e)}: no longer measured` }));
  for (const { key, strategy, name, where, before, after, newGroundTruth } of pairs(stored, now, ENFORCED)) {
    if (!isRatio(before) || before.of === 0 || after === undefined) continue;
    const at = { key, strategy, name, before };
    if (!isRatio(after) || after.of === 0) out.push({ ...at, text: `${where}: was ${format(before)}, now ${format(after)}` });
    else if (newGroundTruth) {
      if (missesOf(after) > missesOf(before)) out.push({ ...at, text: `${where}: misses rose from ${missesOf(before)} to ${missesOf(after)} under a new ground truth (${format(before)} to ${format(after)})` });
    } else if (compare(after, before) < 0) out.push({ ...at, text: `${where}: fell from ${format(before)} to ${format(after)}` });
  }
  return out;
}

/**
 * Every enforced stored score the current run is below: a lower share, a share that is no longer
 * scored, or a repo no longer measured. A stored score with no value cannot fall. When the
 * language's ground truth version changed, the shares were measured against two ground truths, so a
 * score falls only when it misses more than it did; the run is then that language's new baseline.
 */
export function falls(stored: Stored, now: Stored): string[] {
  return fallsOf(stored, now).map((f) => f.text);
}

/** The scores whose fall can be accepted: edge recall, when a fix removed edges that were wrong. */
export const ACCEPTABLE_FALLS: readonly ScoreName[] = ["edgeRecall"];

const clone = (s: Stored): Stored => JSON.parse(JSON.stringify(s)) as Stored;

/**
 * The current run with each fall accepted for an issue: "the new score is recorded with the issue
 * that removed them, and edge precision must still be 100%." Refused when a fall is in a score that
 * cannot be accepted, or when edge precision is below 100% for the fallen score's repo and resolution.
 */
export function acceptFalls(stored: Stored, now: Stored, issue: number): { stored: Stored; accepted: string[] } | { refused: string[] } {
  const out = carryAccepted(stored, now);
  const byKey = new Map(out.entries.map((e) => [keyOf(e), e]));
  const refused: string[] = [];
  const accepted: string[] = [];
  for (const f of fallsOf(stored, now)) {
    const e = f.key === undefined ? undefined : byKey.get(f.key);
    if (e === undefined || f.strategy === undefined || f.name === undefined || f.before === undefined || !ACCEPTABLE_FALLS.includes(f.name)) {
      refused.push(`${f.text}: only a fall in ${ACCEPTABLE_FALLS.join(", ")} can be accepted`);
      continue;
    }
    const right = e.strategies[f.strategy].edgePrecision;
    if (!isRatio(right) || right.of === 0 || right.n !== right.of) {
      refused.push(`${f.key} ${f.strategy} edgePrecision is ${format(right)}, not 100%, so the fall in ${f.name} is not accepted`);
      continue;
    }
    const after = scoreOf(e.strategies[f.strategy], f.name);
    if (!isRatio(after)) {
      refused.push(`${f.text}: no score to record`);
      continue;
    }
    e.strategies[f.strategy][f.name] = { ...after, fallAccepted: { issue, was: { n: f.before.n, of: f.before.of } } };
    accepted.push(`${f.text}, accepted in #${issue}`);
  }
  return refused.length > 0 ? { refused } : { stored: out, accepted };
}

/** The issue number after `--accept-fall`, null when the flag is absent, or an error. */
export function acceptFallIssue(args: string[]): number | null | { error: string } {
  const at = args.indexOf("--accept-fall");
  if (at < 0) return null;
  const issue = args[at + 1];
  if (issue === undefined || !/^[1-9][0-9]*$/.test(issue)) return { error: "--accept-fall needs the issue number that caused the fall" };
  if (!args.includes("--write")) return { error: "--accept-fall is given with --write" };
  return Number(issue);
}

/** The current run, with each stored accepted fall kept on the score it was recorded on while that score is unchanged. */
export function carryAccepted(stored: Stored, now: Stored): Stored {
  const out = clone(now);
  const before = new Map(stored.entries.map((e) => [keyOf(e), e]));
  for (const e of out.entries) {
    const b = before.get(keyOf(e));
    if (b === undefined) continue;
    for (const strategy of STRATEGIES)
      for (const name of SCORE_NAMES) {
        const was = scoreOf(b.strategies[strategy], name);
        const is = scoreOf(e.strategies[strategy], name);
        if (isRatio(was) && isRatio(is) && was.fallAccepted !== undefined && was.n === is.n && was.of === is.of) e.strategies[strategy][name] = { ...is, fallAccepted: was.fallAccepted };
      }
  }
  return out;
}

/** Every stored score the current run is above, which the pull request that stores it shows the run for. */
export function rises(stored: Stored, now: Stored): string[] {
  const out: string[] = [];
  for (const { where, before, after } of pairs(stored, now, SCORE_NAMES)) {
    if (after === undefined || !isRatio(after) || after.of === 0) continue;
    if (!isRatio(before) || before.of === 0) out.push(`${where}: now ${format(after)}, was ${format(before)}`);
    else if (compare(after, before) > 0) out.push(`${where}: rose from ${format(before)} to ${format(after)}`);
  }
  return out;
}
