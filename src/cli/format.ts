// The text `code-graph` prints for the graph's answers, in tmb's wording where tmb has a line for
// the same fact (tmb 2ac0641, src/cli/commands/graph.ts and index-code.ts).
import { type AreaEdges, type BuildStats, type CalleeRow, type CallsTo, type DuplicatesResult, type Hit, type MapResult, NODE_LABELS, notReadLines, type NotReadNote, notReadSummary, type ScopeResult, type SymbolCard } from "../index.ts";
import type { UnresolvedCalls, UnresolvedCallSite } from "../index.ts";
import { callCountsText, unresolvedCallsText } from "../read/index.ts";
import { DEAD_CODE_CATEGORIES, type DeadCodeAnswer } from "../index.ts";
import type { CoveringTest, ImpactAnswer, ImpactCaller, ImpactNode, NameMiss, PathAnswer, TestsForAnswer } from "../index.ts";

/** The headline of an index: what was built from which commit, with its counts. */
export function indexedLine(ref: string, stats: BuildStats): string {
  const notRead = notReadSummary(stats.notRead);
  return `Indexed ${ref} at ${stats.commit.slice(0, 12)}: ${stats.files} files, ${stats.symbols} symbols, ${stats.functions} functions, ${stats.edges} references, ${callCountsText(stats.calls, unresolvedCallsText(stats.unresolvedCalls))}, ${stats.unresolvedImports} ${stats.unresolvedImports === 1 ? "import" : "imports"} of the repo's own code not resolved to a file; parsed ${stats.parsed}, reused ${stats.reused}; ${stats.notParsed} ${stats.notParsed === 1 ? "file" : "files"} not parsed${notRead === "" ? "" : `; ${notRead}`}.`;
}

export function mapLines(answer: MapResult): string[] {
  const lines: string[] = [];
  if (answer.dirs.length === 0) lines.push(`No directory ${answer.root} in the graph.`);
  for (const dir of answer.dirs) {
    lines.push(`${dir.path}/  (${dir.fileCount} files)${dir.summary ? `  ${dir.summary}` : ""}`);
    for (const file of dir.files ?? []) lines.push(`  ${file.path}${file.symbols ? `  [${file.symbols} symbols]` : ""}${file.summary ? `  ${file.summary}` : ""}`);
  }
  if (answer.truncated) lines.push("…cut short; pass a directory or a smaller --depth.");
  return lines;
}

const areasTag = (areas: string[] | undefined): string => (areas === undefined || areas.length === 0 ? "" : `  [${areas.join(", ")}]`);

function hitLine(hit: Hit): string {
  if (hit.kind === "symbol") return `${hit.symbolKind.padEnd(9)} ${hit.qualifiedName}  ${hit.path}:${hit.line ?? "?"}${areasTag(hit.areas)}${hit.signature ? `\n  ${hit.signature}` : ""}`;
  if (hit.kind === "file") return `${hit.kind.padEnd(9)} ${hit.path}${areasTag(hit.areas)}${hit.summary ? `  ${hit.summary}` : ""}`;
  return `${hit.kind.padEnd(9)} ${hit.path}${hit.summary ? `  ${hit.summary}` : ""}`;
}

export function findLines(answer: { hits: Hit[] } & NotReadNote): string[] {
  return answer.hits.length === 0 ? ["No matches.", ...notReadLines(answer)] : answer.hits.map(hitLine);
}

/** A row's lines, `12, 15, 20 (+30 more)`, or `?` when none is known. */
function linesText(row: { lines: number[]; moreLines: number }): string {
  if (row.lines.length === 0) return "?";
  return `${row.lines.join(", ")}${row.moreLines > 0 ? ` (+${row.moreLines} more)` : ""}`;
}

/** A titled list of rows, each made by `line`, with how many were left out past the cap. */
function listLines<T>(title: string, rows: readonly T[], more: number, line: (row: T) => string): string[] {
  if (rows.length === 0) return [];
  const lines = [`  ${title}:`, ...rows.map((row) => `    ${line(row)}`)];
  if (more > 0) lines.push(`    …and ${more} more`);
  return lines;
}

/** Where a listed call goes: its definition's file, external, or unresolved. */
function calleeWhere(c: CalleeRow): string {
  if (c.target) return c.target.path;
  return c.state === "external" ? "external" : "unresolved";
}

/** A setting's readers; with none, the card says no read is proven, since a read the graph cannot prove may still exist. */
function settingReaderLines(card: SymbolCard): string[] {
  if (card.settingReaders.length === 0) return ["  read by: no read of it or of a key below it is proven; code may still read it in a way the graph does not prove."];
  return listLines("read by", card.settingReaders, card.more.settingReaders, (r) => `${r.qualifiedName}  ${r.path}:${linesText(r)}  key ${r.key}`);
}

export function cardLines(card: SymbolCard): string[] {
  const s = card.symbol;
  const lines = [`${s.kind} ${s.qualifiedName}  ${s.path}:${s.startLine ?? "?"}-${s.endLine ?? "?"}`];
  if (s.signature && s.kind !== NODE_LABELS.file) lines.push(`  ${s.signature}`);
  if (card.areas.length > 0) lines.push(`  areas: ${card.areas.join(", ")}`);
  const ref = (r: { qualifiedName: string; path: string; lines: number[]; moreLines: number }) => `${r.qualifiedName}  ${r.path}:${linesText(r)}`;
  if (s.kind === NODE_LABELS.setting) {
    // A key is no call's or import's target and calls nothing: its readers stand in those sections' place.
    lines.push(...settingReaderLines(card));
  } else {
    lines.push(...listLines("called by", card.callers, card.more.callers, ref), ...listLines("imported by", card.importers, card.more.importers, ref));
    const calls = card.callees.filter((c) => c.edge !== "imports");
    if (calls.length > 0) lines.push("  calls:", ...calls.map((c) => `    ${c.name}  ${calleeWhere(c)}  at ${linesText(c)}`));
    if (card.more.callees > 0) lines.push(`    …and ${card.more.callees} more`);
    lines.push(
      ...listLines("may be called by", card.mayCallers, card.more.mayCallers, (r) => `${ref(r)}  ${r.label} (${r.rule})`),
      ...listLines("may call", card.mayCallees, card.more.mayCallees, (r) => `${r.qualifiedName}  ${r.path}  at ${linesText(r)}  ${r.label} (${r.rule})`),
    );
    // A settings file's card lists the readers of its keys; any other file or symbol has none.
    if (card.settingReaders.length > 0) lines.push(...settingReaderLines(card));
  }
  lines.push(
    ...listLines("tables it writes are read by", card.tableReaders, card.more.tableReaders, (r) => `${ref(r)}  table ${r.table}`),
    ...listLines("settings it reads", card.settingsRead, card.more.settingsRead, (r) => `${r.name}  ${r.path}:${r.line ?? "?"}  read at ${linesText(r)}`),
  );
  if (card.calls.resolved + card.calls.external + card.calls.unresolved > 0) lines.push(`  ${callCountsText(card.calls)}`);
  if (card.callsNote) lines.push(`  ${card.callsNote}`);
  if (card.tests.length > 0) lines.push("  tests:", ...card.tests.map((t) => `    ${t}`));
  if (card.unresolved.count > 0) lines.push(`  ${card.unresolved.count} unresolved references name it but are not proven to mean it.`);
  if (card.concepts.length > 0) lines.push(`  concepts: ${card.concepts.map((c) => `${c.name} (${c.status})`).join(", ")}`);
  return lines;
}

/** The calls to a name the project does not define, by call state, each state's callers capped. */
function callsToLines(calls: CallsTo): string[] {
  const counts = calls.states.map((s) => `${s.state} ${s.count}`).join(", ");
  const lines = [`No symbol ${calls.name} is defined; the project calls it ${calls.total} ${calls.total === 1 ? "time" : "times"} (${counts}):`];
  for (const state of calls.states) lines.push(...listLines(`${state.state} (${state.count})`, state.callers, state.more, (r) => `${r.qualifiedName}  ${r.path}:${linesText(r)}`));
  return lines;
}

export function symbolLines(answer: { cards: SymbolCard[]; more: number; callsTo?: CallsTo } & NotReadNote): string[] {
  const lines =
    answer.cards.length > 0
      ? answer.cards.flatMap(cardLines)
      : answer.callsTo
        ? callsToLines(answer.callsTo)
        : [answer.unreadFile ? "No symbols." : "No such symbol or file.", ...notReadLines(answer)];
  if (answer.more > 0) lines.push(`…and ${answer.more} more with that name; pass --path.`);
  return lines;
}

export function scopeLines(answer: ScopeResult & NotReadNote): string[] {
  const fileLine = (f: { path: string; via: string[]; areas: string[] }) => `  ${f.path}  (${f.via.join(", ")})${areasTag(f.areas)}`;
  const lines = [answer.files.length === 0 ? "No files in scope." : "Files:", ...answer.files.map(fileLine)];
  if (answer.tests.length > 0) lines.push("Tests:", ...answer.tests.map(fileLine));
  if (answer.files.length === 0 && answer.tests.length === 0) lines.push(...notReadLines(answer));
  if (answer.unresolvedAnchors.length > 0) lines.push(`Not found: ${answer.unresolvedAnchors.join(", ")}`);
  if (answer.concepts.length > 0) lines.push(`Concepts: ${answer.concepts.map((c) => `${c.name} (${c.status})`).join(", ")}`);
  return lines;
}

/** The edges between areas: the file pairs with their sample edges, or the counts by area, with the page and the totals. */
export function areaEdgesLines(answer: AreaEdges): string[] {
  const kinds = answer.kind === null ? "calls and imports" : `${answer.kind}s`;
  const edges = `${answer.edges} ${answer.edges === 1 ? "edge" : "edges"}`;
  const shown = answer.view === "pairs" ? answer.pairs.length : answer.rows.length;
  const page = answer.total > shown ? `; showing ${shown === 0 ? "none" : `${answer.offset + 1}-${answer.offset + shown}`} of ${answer.total} (--offset, --limit)` : "";
  const areaName = (area: string | null) => area ?? "(no area)";
  if (answer.view === "pairs") {
    const lines = [`${kinds} from ${answer.from} to ${answer.to}: ${edges} in ${answer.total} file ${answer.total === 1 ? "pair" : "pairs"}${page}`];
    for (const pair of answer.pairs) {
      lines.push(`  ${pair.source} -> ${pair.target}  (${pair.count})`);
      lines.push(...pair.samples.map((e) => `    ${e.kind.padEnd(6)} ${e.caller} -> ${e.callee}  line ${e.line ?? "?"}`));
      if (pair.more > 0) lines.push(`    …and ${pair.more} more`);
    }
    return lines;
  }
  if (answer.view === "matrix") {
    if (answer.total === 0) return [`No ${kinds} between areas.`];
    return [`${kinds} between areas: ${edges}${page}`, ...answer.rows.map((row) => `  ${row.from} -> ${row.to}  ${row.count}`)];
  }
  const head = answer.view === "from" ? `${kinds} from ${answer.from} to other areas: ${edges}${page}` : `${kinds} into ${answer.to} from other areas: ${edges}${page}`;
  return [head, ...answer.rows.map((row) => `  ${answer.view === "from" ? "to" : "from"} ${areaName(row.area)}  ${row.count}`)];
}

/** The unresolved calls of one page: a headline with the totals, then each group with its names or reasons and its call sites. */
export function unresolvedLines(answer: UnresolvedCalls): string[] {
  if (answer.totalCalls === 0) return ["No unresolved calls."];
  const shown = answer.groups.length === 0 ? "none on this page" : `${answer.offset + 1} to ${answer.offset + answer.groups.length}`;
  const lines = [`Unresolved calls: ${answer.totalCalls} in ${answer.totalGroups} ${answer.totalGroups === 1 ? "group" : "groups"} by ${answer.by}; showing ${shown}.`];
  const site = (s: UnresolvedCallSite) => `${s.caller}  ${s.path}:${s.line ?? "?"}`;
  if (answer.by === "reason") {
    for (const group of answer.groups) {
      lines.push(`${group.reason}  ${group.calls} ${group.calls === 1 ? "call" : "calls"}`);
      lines.push(`  names: ${group.names.map((n) => `${n.name} ${n.calls}`).join(", ")}${group.moreNames > 0 ? ` (+${group.moreNames} more)` : ""}`);
      lines.push(...listLines("called at", group.sites, group.more, site));
    }
  } else {
    for (const group of answer.groups) {
      lines.push(`${group.name}  ${group.calls} ${group.calls === 1 ? "call" : "calls"}`);
      lines.push(`  reasons: ${group.reasons.map((r) => `${r.reason} ${r.calls}`).join(", ")}`);
      lines.push(...listLines("called at", group.sites, group.more, site));
    }
  }
  if (answer.nextOffset !== undefined) lines.push(`…more groups; pass --offset ${answer.nextOffset}.`);
  return lines;
}

/** Each group under its key and count, its members by qualified name, kind and place, and how many groups are past this page. */
export function duplicatesLines(answer: DuplicatesResult): string[] {
  if (answer.groups.length === 0) return [answer.total === 0 ? "No duplicates." : `No groups past ${answer.offset}; there are ${answer.total}.`];
  const lines: string[] = [];
  for (const group of answer.groups) {
    const what = group.by === "name" ? `name ${group.key} (${group.family})` : `signature ${group.key}`;
    lines.push(`${what}: ${group.count}`);
    for (const m of group.members) lines.push(`  ${m.kind.padEnd(9)} ${m.qualifiedName}  ${m.path}:${m.startLine ?? "?"}-${m.endLine ?? "?"}`);
    if (group.more > 0) lines.push(`  …and ${group.more} more`);
  }
  if (answer.more > 0) lines.push(`…${answer.more} more groups; pass --offset ${answer.offset + answer.groups.length}.`);
  return lines;
}

/** The dead-code listing: the totals per list, then this page's rows under their list, each with the unresolved calls of its name. */
export function deadLines(answer: DeadCodeAnswer): string[] {
  const lines = [`Totals: ${DEAD_CODE_CATEGORIES.map((category) => `${category} ${answer.totals[category]}`).join(", ")}`];
  if (answer.rows.length === 0) lines.push("No rows.");
  let heading = "";
  for (const row of answer.rows) {
    if (row.category !== heading) {
      heading = row.category;
      lines.push(`${heading}:`);
    }
    const where = row.path === "" ? "" : `  ${row.path}:${row.line ?? "?"}`;
    const unresolved = row.unresolvedSameName === 0 ? "" : `  (${row.unresolvedSameName} unresolved ${row.unresolvedSameName === 1 ? "call shares" : "calls share"} its name)`;
    lines.push(`  ${row.kind.padEnd(11)} ${row.qualifiedName}${where}${unresolved}`);
  }
  if (answer.more > 0) lines.push(`…and ${answer.more} more; pass --offset ${answer.offset + answer.rows.length}.`);
  return lines;
}

const nodeText = (node: ImpactNode): string => `${node.qualifiedName}  ${node.path}:${node.line ?? "?"}`;

/** A name that resolved to no single symbol: its candidates, or the nearest names. */
function missLines(miss: NameMiss): string[] {
  if (miss.candidates !== undefined) return [`${miss.name} names ${miss.candidates.length} symbols; pick one with --path <file> or path#name:`, ...miss.candidates.map((c) => `  ${c.kind.padEnd(9)} ${nodeText(c)}`)];
  const lines = [`No symbol or file ${miss.name} in the graph.`];
  if (miss.nearest !== undefined) lines.push("Nearest names:", ...miss.nearest.map((n) => `  ${n.kind.padEnd(9)} ${n.qualifiedName}  ${n.path}`));
  return lines;
}

const testLine = (t: CoveringTest): string => `  ${t.test}  depth ${t.depth}, reaches ${t.reaches.qualifiedName}  ${t.reaches.path}`;

export function impactLines(answer: ImpactAnswer): string[] {
  if (answer.symbol === null) return missLines(answer.miss);
  const callerLine = (c: ImpactCaller) => `  ${String(c.depth).padStart(2)}  ${c.qualifiedName}  ${c.path}:${c.callLine ?? "?"}  calls ${c.calls}`;
  const lines = [`Impact of ${answer.symbol.kind} ${nodeText(answer.symbol)}${answer.depth === null ? "" : `, to depth ${answer.depth}`}:`];
  lines.push(`Callers (${answer.total}):`);
  if (answer.total === 0) lines.push("  none proven");
  lines.push(...answer.callers.map(callerLine));
  if (answer.more > 0) lines.push(`  …and ${answer.more} more; pass --offset ${answer.offset + answer.callers.length}.`);
  if (answer.mayCallers !== undefined) {
    lines.push(`May callers, reached only through a may edge (${answer.mayTotal}):`);
    lines.push(...answer.mayCallers.map((c) => `${callerLine(c)}  [${c.label}]`));
    if ((answer.mayMore ?? 0) > 0) lines.push(`  …and ${answer.mayMore} more; pass --offset ${answer.offset + answer.mayCallers.length}.`);
  }
  lines.push(`Tests (${answer.tests.length}):`, ...(answer.tests.length === 0 ? ["  none found"] : answer.tests.map(testLine)));
  if (answer.mayTests !== undefined && answer.mayTests.length > 0) lines.push(`May tests (${answer.mayTests.length}):`, ...answer.mayTests.map(testLine));
  return lines;
}

export function testsForLines(answer: TestsForAnswer): string[] {
  const lines = answer.misses.flatMap(missLines);
  if (answer.symbols.length === 0) return lines;
  lines.push(`Tests for ${answer.symbols.map((s) => s.qualifiedName).join(", ")} (${answer.tests.length}):`);
  if (answer.tests.length === 0) lines.push("  none found");
  lines.push(...answer.tests.map((t) => `${testLine(t)}, for ${t.symbol}`));
  return lines;
}

export function pathLines(answer: PathAnswer): string[] {
  if ("misses" in answer) return answer.misses.flatMap(missLines);
  if (answer.paths.length === 0) return [answer.note ?? `No call path within ${answer.maxDepth} calls.`];
  const lines: string[] = [];
  answer.paths.forEach((p, i) => {
    lines.push(`Path ${i + 1} (${p.length} ${p.length === 1 ? "call" : "calls"}):`);
    for (const step of p.steps) lines.push(step.callLine === undefined ? `  ${nodeText(step)}` : `  → ${step.qualifiedName}  ${step.path}:${step.line ?? "?"}  (called at line ${step.callLine ?? "?"})`);
  });
  if (answer.cut) lines.push(`…cut at ${answer.paths.length} paths.`);
  return lines;
}
