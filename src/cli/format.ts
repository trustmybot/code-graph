// The text `code-graph` prints for the graph's answers, in tmb's wording where tmb has a line for
// the same fact (tmb 2ac0641, src/cli/commands/graph.ts and index-code.ts).
import { type BuildStats, type CalleeRow, type CallCounts, type Hit, type LanguageCount, type MapResult, NODE_LABELS, notReadLines, type NotReadNote, notReadSummary, type ScopeResult, type SymbolCard, type UnresolvedCallCount } from "../index.ts";

/** "calls written: 5 (3 resolved, 1 external, 1 unresolved)"; `detail` follows the unresolved count inside the brackets. */
export function callCountsText(calls: CallCounts, detail = ""): string {
  const total = calls.resolved + calls.external + calls.unresolved;
  return `calls written: ${total} (${calls.resolved} resolved, ${calls.external} external, ${calls.unresolved} unresolved${detail})`;
}

/** "; unresolved calls by reason: indirect 12, not-stated 3"; "" when there are none. */
export function unresolvedCallsText(counts: readonly UnresolvedCallCount[]): string {
  return counts.length === 0 ? "" : `; unresolved calls by reason: ${counts.map(({ reason, calls }) => `${reason} ${calls}`).join(", ")}`;
}

/** "TypeScript 412, Markdown 96, no language 4": the counts in their order; "" when there are none. */
export function languageCountsLine(counts: readonly LanguageCount[]): string {
  return counts.map(({ language, files }) => `${language ?? "no language"} ${files}`).join(", ");
}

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

export function symbolLines(answer: { cards: SymbolCard[]; more: number } & NotReadNote): string[] {
  const lines = answer.cards.length === 0 ? [answer.unreadFile ? "No symbols." : "No such symbol or file.", ...notReadLines(answer)] : answer.cards.flatMap(cardLines);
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
