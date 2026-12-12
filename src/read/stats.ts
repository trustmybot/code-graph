// What a repo's graph holds, as `code-graph stats` and the MCP tool code_graph_stats answer it,
// and the count lines other answers share.
import type { Database } from "bun:sqlite";
import { type CallCounts, callsOf, type LanguageCount, languageCounts, layerInformationalNoteParts, layerNoteParts, layerNotRead, notReadSummary, type UnresolvedCallCount, unresolvedCallsOf } from "../index.ts";
import type { GraphRead } from "./repo.ts";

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

/** What the read's layer holds, every count from that layer, with its notes split into the parts the user can act on and the rest. */
export function statsOf(db: Database, layer: GraphRead["layer"]) {
  const actionable = layerNoteParts(layer.actionable_note);
  const informational = layerInformationalNoteParts(layer);
  return {
    commit: layer.commit_sha,
    builtAt: layer.built_at,
    strategy: layer.strategy,
    files: layer.files,
    symbols: layer.symbols,
    functions: layer.functions,
    references: layer.edges,
    unresolvedImports: layer.unresolved_imports,
    notParsed: layer.not_parsed,
    calls: callsOf(db, layer.layer),
    unresolvedCalls: unresolvedCallsOf(db, layer.layer),
    languages: languageCounts(db, layer.layer),
    notRead: layerNotRead(db, layer.layer),
    notes: { actionable, informational },
  };
}

export function statsLines(stats: ReturnType<typeof statsOf>): string[] {
  const notRead = notReadSummary(stats.notRead);
  const lines = [
    `Built from ${stats.commit} at ${stats.builtAt}, by ${stats.strategy} resolution.`,
    `${stats.files} files, ${stats.symbols} symbols, ${stats.functions} functions, ${stats.references} references; ${stats.unresolvedImports} ${stats.unresolvedImports === 1 ? "import" : "imports"} of the repo's own code not resolved to a file; ${stats.notParsed} ${stats.notParsed === 1 ? "file" : "files"} not parsed.`,
    `${callCountsText(stats.calls, unresolvedCallsText(stats.unresolvedCalls))}.`,
  ];
  const languages = languageCountsLine(stats.languages);
  lines.push(`Languages: ${languages === "" ? "none" : languages}.`);
  if (notRead !== "") lines.push(`${notRead.charAt(0).toUpperCase()}${notRead.slice(1)}.`);
  lines.push(...stats.notes.actionable.map((note) => `Note (actionable): ${note}`), ...stats.notes.informational.map((note) => `Note (informational): ${note}`));
  return lines;
}
