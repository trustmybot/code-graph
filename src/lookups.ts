// The lookups: what the project looks like, where X lives, and what calls or imports X and
// which tests cover it. Each answers from one layer of the graph, and a reference that could
// not be proven is reported as unresolved, never guessed.
import type { Database } from "bun:sqlite";
import { STOPWORDS, splitWords } from "./extract.ts";
import { CREATING_WRITE, NODE_LABELS, SQL_DATA, type UnresolvedReason } from "./languages/index.ts";
import type { Actor } from "./actor.ts";
import { areasOf, areasOfSymbols, type Concept, conceptsOn, type Lane, laneOfSymbolAreas, placementText } from "./knowledge/index.ts";
import { CALL_STATES, type CallState } from "./resolve.ts";

export const MAP_MAX_NODES = 500;
export const FIND_MAX = 50;
/** The most rows a card lists in each of its lists (callers, importers, callees, may callers, may callees, table readers, settings read and setting readers); the rest are counted. */
export const CARD_LIST_MAX = 50;
/** The most lines one row lists; the rest are counted. */
export const ROW_LINES_MAX = 10;
const SYMBOL_MATCHES_MAX = 10;
const MIN_AND_HITS = 3;
/** The edge kinds that are calls: a symbol's callers, its call edges drawn, and the references that reach its tests. */
export const CALL_EDGES: readonly string[] = ["calls", "instantiates", "runs", "sources"];
/**
 * The edge of a read of a settings key (CODE_GRAPH.md, "Settings keys"): no call and no reference a
 * card lists among callers or callees; only `settingsRead` and `settingReaders` show it.
 */
const SETTING_READ_EDGE = "reads_config";
/**
 * The edges of a read and a write of a field (CODE_GRAPH.md, "Edges on proof"): no call and no
 * reference a card lists among callers or callees; only `fieldsRead`, `fieldsWritten`,
 * `fieldReaders` and `fieldWriters` show them.
 */
const FIELD_READ_EDGE = "reads_field";
const FIELD_WRITE_EDGE = "writes_field";

export type FileNode = { path: string; lane: string; summary: string; lang: string | null; symbols: number };
export type DirNode = { path: string; summary: string; fileCount: number; files?: FileNode[] };
export type MapResult = { root: string; depth: number; dirs: DirNode[]; truncated: boolean };

/** Keeps a path in a search or a scope; built from the areas to look in and to leave out. */
export type PathFilter = (path: string) => boolean;
/** Keeps a function or a class in a search by its own areas: its placements, then its file's. */
export type SymbolFilter = (symbol: { path: string; qualifiedName: string }) => boolean;
/** The area filters of a search or a scope: a file-level row by its file's areas, a symbol by its own (CODE_GRAPH.md, "Areas: cases"). */
export type AreaFilters = { path: PathFilter; symbol: SymbolFilter };

/** Whether a hit stays in a search narrowed to areas; a directory is in no area, so it never does. */
function keptByAreas(filter: AreaFilters, hit: Hit): boolean {
  if (hit.kind === "dir") return false;
  return hit.kind === "symbol" ? filter.symbol({ path: hit.path, qualifiedName: hit.qualifiedName }) : filter.path(hit.path);
}

/**
 * A hit on a file names the file's areas, and one on a symbol the symbol's own, the main area first.
 * Each says whether it is test code or production code: a file by its lane, a symbol by its own areas.
 */
export type Hit =
  | { kind: "symbol"; name: string; qualifiedName: string; symbolKind: string; path: string; line: number | null; signature: string; doc: string; areas?: string[]; lane?: Lane }
  | { kind: "file"; path: string; summary: string; lane: string; areas?: string[] }
  | { kind: "dir"; path: string; summary: string };

export type SymbolRef = { qualifiedName: string; kind: string; path: string; line: number | null };

/** One caller or importer, listed once with the lines it refers from: the first few, and a count of the rest. */
export type RefRow = { qualifiedName: string; kind: string; path: string; lines: number[]; moreLines: number };

/** One thing a symbol refers to, listed once with the lines it is referred to on. */
export type CalleeRow = {
  name: string;
  edge: string;
  resolution: string;
  /** A call's state: resolved, external, or unresolved; null for a reference that is no call (trustmybot/tmb#477). */
  state: CallState | null;
  /** Where a resolved call goes; for a call of its own symbol (`own`), that symbol. */
  target: { qualifiedName: string; path: string } | null;
  /** 1 on a call proven to run code of the symbol it is written in, which has no edge (CODE_GRAPH.md, "The three states of a call site"). */
  own?: 1;
  /** Why an unresolved call has no target, when its language states it (CODE_GRAPH.md, "The three states of a call site"); never a target. */
  reason?: UnresolvedReason;
  lines: number[];
  moreLines: number;
};

/**
 * One symbol at the other end of may edges (CODE_GRAPH.md, "Edges on proof"), with the lines of their
 * call sites. `candidates` is the call sites' number of may edges, shown as `label`, "may, 1 of N";
 * call sites with another N or rule are another row.
 */
export type MayEdgeRow = RefRow & { edge: string; rule: string; candidates: number; label: string };

/** One symbol that reads a table the card's symbol writes, with the lines of its reading statements (trustmybot/tmb#148). */
export type TableReaderRow = RefRow & { table: string };

/**
 * One settings key a symbol reads (CODE_GRAPH.md, "Settings keys"): the key's name, its file and the
 * line it is written on, with the line where it is first read in the symbol (in each symbol, for a file).
 */
export type SettingReadRow = { name: string; path: string; line: number | null; lines: number[]; moreLines: number };

/** One symbol that reads a setting or a key below it, with the key it reads and the line of its first read of that key. */
export type SettingReaderRow = RefRow & { key: string };

/** One field a symbol reads or writes, with the lines it does so on. */
export type FieldRow = { qualifiedName: string; path: string; line: number | null; lines: number[]; moreLines: number };

/** The calls written in a symbol, by state (trustmybot/tmb#252); the three add up to every call written there. */
export type CallCounts = { resolved: number; external: number; unresolved: number };

export type SymbolCard = {
  symbol: { kind: string; qualifiedName: string; path: string; startLine: number | null; endLine: number | null; signature: string; doc: string; exported: boolean };
  /** Proven references that call, construct, run or source it, one row per caller. */
  callers: RefRow[];
  /** Proven imports of it, or of its file when it is a file, one row per importer. */
  importers: RefRow[];
  /** What it references, one row each, resolved to its definition only on proof; a read of a settings key is in `settingsRead` instead. */
  callees: CalleeRow[];
  /** Symbols with a may edge into it (into a symbol of it, for a file), apart from `callers` and never counted in them. */
  mayCallers: MayEdgeRow[];
  /** Targets of may edges out of it and the unnamed functions it owns, apart from `callees` and never counted in them. */
  mayCallees: MayEdgeRow[];
  /**
   * Other symbols that read a table it writes, one row per reader and table, apart from `callers` and
   * never counted in them; the store alone, a write whose table the code does not name, gives none.
   */
  tableReaders: TableReaderRow[];
  /**
   * The settings keys it reads, one row per key, by proven `reads_config` edges: a named symbol's own
   * reads and those of the unnamed functions inside it; a file's, every read made in it.
   */
  settingsRead: SettingReadRow[];
  /**
   * For a setting: the symbols that read it or a key below it; for a settings file: the readers of every
   * key in it. One row per reader and key read; empty for any other node.
   */
  settingReaders: SettingReaderRow[];
  /**
   * The fields it reads and those it writes, one row per field, by proven `reads_field` and
   * `writes_field` edges: a named symbol's own accesses and those of the unnamed functions inside it;
   * a file's, every access made in it.
   */
  fieldsRead: FieldRow[];
  fieldsWritten: FieldRow[];
  /** For a field: the symbols that read it and those that write it, one row per symbol; empty for any other node. */
  fieldReaders: RefRow[];
  fieldWriters: RefRow[];
  /** How many distinct rows of each list were left out past the cap. */
  more: {
    callers: number;
    importers: number;
    callees: number;
    mayCallers: number;
    mayCallees: number;
    tableReaders: number;
    settingsRead: number;
    settingReaders: number;
    fieldsRead: number;
    fieldsWritten: number;
    fieldReaders: number;
    fieldWriters: number;
  };
  /**
   * The calls written in it and in the unnamed functions inside it, by state: resolved to the repo's
   * code, external (code outside the repo: built-ins and packages), and unresolved (trustmybot/tmb#252).
   */
  calls: CallCounts;
  /** One line when some of its calls are unresolved, so the reader searches its body for the rest. */
  callsNote?: string;
  /**
   * Test files that reach it through a proven reference, directly or through one caller, by path; and a
   * test function or class inside a production file that refers to it directly, as `path#QualifiedName`.
   */
  tests: string[];
  /** References that name it but could not be proven to mean it: possible callers, not facts. */
  unresolved: { count: number; sample: SymbolRef[] };
  concepts: { name: string; status: string }[];
  /** Its areas, the main one first: a file's by pattern and placement, a symbol's own as areasOfSymbols answers them. */
  areas: string[];
  /** Test code or production code: a file's lane, or for a function or class, "test" when "tests" is among its areas. */
  lane: Lane;
};

export type ScopeFile = { path: string; lane: string; summary: string; via: string[]; areas: string[] };
export type ScopeResult = {
  files: ScopeFile[];
  tests: ScopeFile[];
  unresolvedAnchors: string[];
  concepts: { name: string; kind: string; status: string; statusReason: string | null }[];
  /** A first draft of the task's files, to check and edit before task_start. */
  draft: { files: string[]; tests: string[] };
};

/** A symbol's row as the lookups read it. */
export type SymbolRow = {
  id: number;
  path: string;
  kind: string;
  qualified_name: string;
  name: string;
  signature: string;
  doc: string;
  start_line: number | null;
  end_line: number | null;
  exported: number;
};

const SYMBOL_COLUMNS = "s.id, s.path, s.kind, s.qualified_name, s.name, s.signature, s.doc, s.start_line, s.end_line, s.exported";

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/** Records a lookup that found nothing, or an answer an agent reports as wrong, so the graph's value can be measured. */
export function recordMiss(db: Database, actor: Actor, lookup: string, query: string, detail = ""): void {
  db.run("INSERT INTO misses (at, lookup, query, detail, actor) VALUES (?, ?, ?, ?, ?)", [new Date().toISOString(), lookup, query, detail, JSON.stringify(actor)]);
}

export function countMisses(db: Database): number {
  return (db.query("SELECT count(*) AS n FROM misses").get() as { n: number }).n;
}

// --- map ---

export function projectMap(db: Database, layer: string, options: { path?: string; depth?: number }): MapResult {
  const root = (options.path ?? ".").replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  const depth = options.depth ?? 2;
  const rootRow = db.query("SELECT depth FROM dirs WHERE layer = ? AND path = ?").get(layer, root) as { depth: number } | null;
  if (rootRow === null) return { root, depth, dirs: [], truncated: false };
  const prefix = root === "." ? "" : `${root}/`;
  const rows = db
    .query("SELECT path, summary, file_count, depth FROM dirs WHERE layer = ? AND (path = ? OR path LIKE ? ESCAPE '\\') AND depth <= ? ORDER BY path")
    .all(layer, root, `${prefix.replace(/[\\%_]/g, "\\$&")}%`, rootRow.depth + depth - 1) as { path: string; summary: string; file_count: number; depth: number }[];
  const fileQuery = db.query(
    `SELECT f.path, f.lane, f.summary, f.lang, (SELECT count(*) FROM symbols s WHERE s.layer = f.layer AND s.path = f.path AND s.kind <> '${NODE_LABELS.file}' AND s.unnamed = 0) AS symbols FROM files f WHERE f.layer = ? AND f.dir = ? ORDER BY f.path`,
  );
  const dirs: DirNode[] = [];
  let nodes = 0;
  let truncated = false;
  for (const row of rows) {
    if (nodes >= MAP_MAX_NODES) {
      truncated = true;
      break;
    }
    const node: DirNode = { path: row.path, summary: row.summary, fileCount: row.file_count };
    nodes++;
    if (row.depth < rootRow.depth + depth - 1 || depth === 1) {
      const files = fileQuery.all(layer, row.path) as FileNode[];
      const room = Math.max(0, MAP_MAX_NODES - nodes);
      if (files.length > room) truncated = true;
      node.files = files.slice(0, room);
      nodes += node.files.length;
    }
    dirs.push(node);
  }
  return { root, depth, dirs, truncated };
}

// --- find ---

function queryWords(query: string): string[] {
  return [...new Set(splitWords(query).split(" ").filter((w) => w.length > 1 && !STOPWORDS.has(w)))];
}

function ftsQuery(words: string[], joiner: "AND" | "OR"): string {
  return words.map((w) => `"${w}"*`).join(` ${joiner} `);
}

function symbolHit(row: SymbolRow): Hit {
  return { kind: "symbol", name: row.name, qualifiedName: row.qualified_name, symbolKind: row.kind, path: row.path, line: row.start_line, signature: row.signature, doc: row.doc };
}

function hitKey(hit: Hit): string {
  return hit.kind === "symbol" ? `s:${hit.path}#${hit.qualifiedName}` : `${hit.kind}:${hit.path}`;
}

/**
 * The constant of reciprocal rank fusion (Cormack, Clarke and Büttcher, 2009), used as the paper gives
 * it: a hit's score is 1 / (RRF_K + its rank in its own table's list), so the top of each list counts
 * alike whatever the table's bm25 scale.
 */
const RRF_K = 60;

/**
 * The full-text hits of symbols, files and directories, each table ranked by its own bm25, the three
 * lists merged by reciprocal rank fusion: bm25 scores of different tables are not comparable, so a
 * table with more rows would otherwise take every place. A tie keeps symbols, files, directories order.
 * Symbols rank by their name and doc alone, the signature's column weighted 0, so a symbol matched only
 * through its signature's words scores 0 and comes after every one matched by name or doc; such
 * symbols are ordered among themselves by the bm25 of all columns.
 */
function ftsHits(db: Database, layer: string, words: string[], joiner: "AND" | "OR", limit: number): Hit[] {
  const match = ftsQuery(words, joiner);
  const symbols = (
    db
      .query(
        `SELECT ${SYMBOL_COLUMNS}, bm25(symbols_fts, 0, 0, 1, 1, 0) AS rank FROM symbols_fts JOIN symbols s ON s.id = symbols_fts.symbol_id
        WHERE symbols_fts MATCH ? AND symbols_fts.layer = ? ORDER BY rank, bm25(symbols_fts) LIMIT ?`,
      )
      .all(match, layer, limit) as (SymbolRow & { rank: number })[]
  )
    .filter((row) => row.kind !== NODE_LABELS.file)
    .map(symbolHit);
  const files = (
    db
      .query(
        `SELECT f.path, f.summary, f.lane, bm25(files_fts) AS rank FROM files_fts JOIN files f ON f.layer = files_fts.layer AND f.path = files_fts.path
        WHERE files_fts MATCH ? AND files_fts.layer = ? ORDER BY rank LIMIT ?`,
      )
      .all(match, layer, limit) as { path: string; summary: string; lane: string; rank: number }[]
  ).map((row): Hit => ({ kind: "file", path: row.path, summary: row.summary, lane: row.lane }));
  const dirs = (
    db
      .query(
        `SELECT d.path, d.summary, bm25(dirs_fts) AS rank FROM dirs_fts JOIN dirs d ON d.layer = dirs_fts.layer AND d.path = dirs_fts.path
        WHERE dirs_fts MATCH ? AND dirs_fts.layer = ? ORDER BY rank LIMIT ?`,
      )
      .all(match, layer, limit) as { path: string; summary: string; rank: number }[]
  ).map((row): Hit => ({ kind: "dir", path: row.path, summary: row.summary }));
  return fuseRanks([symbols, files, dirs]);
}

/** Lists each ranked best first, merged by reciprocal rank fusion; a stable sort keeps the lists' order on a tie. */
function fuseRanks(lists: readonly Hit[][]): Hit[] {
  const scored = lists.flatMap((list) => list.map((hit, i) => ({ hit, score: 1 / (RRF_K + i + 1) })));
  return scored.sort((a, b) => b.score - a.score).map(({ hit }) => hit);
}

/** `text` with `\`, `%` and `_` escaped for a LIKE pattern with ESCAPE '\'. */
function likeEscaped(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

type PathEndRow<T extends "files" | "dirs"> = T extends "files" ? { path: string; summary: string; lane: string } : { path: string; summary: string };

/**
 * The first `max` rows of `table`, by path, whose path equals `end` or ends with it after a folder boundary,
 * case ignored: `CODE_GRAPH.md` and `architecture/CODE_GRAPH.md` match `docs/architecture/CODE_GRAPH.md`,
 * `GRAPH.md` does not. With `kept`, the first `max` such rows it keeps, so rows it drops never use up the cap.
 * One query, so a name thousands of files share costs no more than a rare one.
 */
function rowsEndingWith<T extends "files" | "dirs">(
  db: Database,
  layer: string,
  table: T,
  end: string,
  max: number,
  kept: ((row: PathEndRow<T>) => boolean) | null = null,
): PathEndRow<T>[] {
  if (end === "" || end === ".") return [];
  const wanted = end.toLowerCase();
  // LIKE ignores case for ASCII only, so the boundary and the case are checked here too.
  const endsAtBoundary = (row: PathEndRow<T>) => {
    const lower = row.path.toLowerCase();
    return lower === wanted || lower.endsWith(`/${wanted}`);
  };
  const columns = table === "files" ? "path, summary, lane" : "path, summary";
  const statement = db.query(`SELECT ${columns} FROM ${table} WHERE layer = ? AND (path = ? COLLATE NOCASE OR path LIKE ? ESCAPE '\\') ORDER BY path LIMIT ?`);
  const pattern = `%/${likeEscaped(end)}`;
  if (kept === null) return (statement.all(layer, end, pattern, max) as PathEndRow<T>[]).filter(endsAtBoundary);
  // A filter may drop any number of rows, so the rows are read in order, unlimited (-1), until `max` pass it.
  const rows: PathEndRow<T>[] = [];
  for (const row of statement.iterate(layer, end, pattern, -1) as IterableIterator<PathEndRow<T>>) {
    if (!endsAtBoundary(row) || !kept(row)) continue;
    rows.push(row);
    if (rows.length >= max) break;
  }
  return rows;
}

/**
 * Symbols named `name`, by qualified or short name, ignoring case; files and unnamed functions left
 * out. Settings keys come after every code symbol, as a top-level key's qualified name is its name.
 */
export function symbolsNamed(db: Database, layer: string, name: string, path?: string): SymbolRow[] {
  const rows = db
    .query(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.kind <> '${NODE_LABELS.file}' AND s.unnamed = 0
         AND (s.qualified_name = ? COLLATE NOCASE OR s.name = ? COLLATE NOCASE)
       ORDER BY s.kind = '${NODE_LABELS.setting}', s.qualified_name = ? DESC, s.name = ? DESC, s.exported DESC, s.path`,
    )
    .all(layer, name, name, name, name) as SymbolRow[];
  return path === undefined ? rows : rows.filter((row) => row.path === path);
}

export function moduleOf(db: Database, layer: string, path: string): SymbolRow | null {
  return db.query(`SELECT ${SYMBOL_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.path = ? AND s.kind = '${NODE_LABELS.file}'`).get(layer, path) as SymbolRow | null;
}

function fileRow(db: Database, layer: string, path: string): { path: string; summary: string; lane: string } | null {
  return db.query("SELECT path, summary, lane FROM files WHERE layer = ? AND path = ?").get(layer, path) as { path: string; summary: string; lane: string } | null;
}

const isSettingHit = (hit: Hit) => hit.kind === "symbol" && hit.symbolKind === NODE_LABELS.setting;

/** The hits with each settings key moved after every other symbol hit, files and directories kept in place, each group in its order. */
function settingsAfterCode(hits: readonly Hit[]): Hit[] {
  const symbols = hits.filter((hit) => hit.kind === "symbol");
  const reordered = [...symbols.filter((hit) => !isSettingHit(hit)), ...symbols.filter(isSettingHit)];
  let next = 0;
  return hits.map((hit) => (hit.kind === "symbol" ? reordered[next++]! : hit));
}

/**
 * Where X lives: exact matches first (symbols by name, then files, then directories whose path equals
 * the query or ends with it at a folder boundary, case ignored, each by path), then a full-text match
 * over symbols, files and directory summaries merged by reciprocal rank fusion; settings keys after code symbols.
 */
export function find(db: Database, layer: string, query: string, k = 10, filter: AreaFilters | null = null): Hit[] {
  const limit = Math.min(Math.max(k, 1), FIND_MAX);
  // A filter drops hits after ranking, so it ranks more of them to fill the list.
  const ranked = filter === null ? limit * 2 : limit * 8;
  const seen = new Set<string>();
  const candidates: Hit[] = [];
  const add = (hit: Hit) => {
    const key = hitKey(hit);
    if (seen.has(key)) return;
    if (filter !== null && !keptByAreas(filter, hit)) return;
    seen.add(key);
    candidates.push(hit);
  };
  const trimmed = query.trim();
  for (const row of symbolsNamed(db, layer, trimmed)) add(symbolHit(row));
  const pathEnd = trimmed.replace(/^\.\//, "");
  // Capped at the candidates ranked, as the full-text lists are: the list keeps at most `limit` of them.
  // The filter applies before the cap, so an area's files that sort after other areas' still fill the list.
  const keptFile = filter === null ? null : (row: PathEndRow<"files">) => keptByAreas(filter, { kind: "file", ...row });
  const keptDir = filter === null ? null : (row: PathEndRow<"dirs">) => keptByAreas(filter, { kind: "dir", ...row });
  for (const row of rowsEndingWith(db, layer, "files", pathEnd, ranked, keptFile)) add({ kind: "file", ...row });
  for (const row of rowsEndingWith(db, layer, "dirs", pathEnd.replace(/\/+$/, ""), ranked, keptDir)) add({ kind: "dir", ...row });
  const words = queryWords(trimmed);
  if (words.length > 0) {
    let found = ftsHits(db, layer, words, "AND", ranked);
    if (found.length < MIN_AND_HITS && words.length > 1) {
      const more = ftsHits(db, layer, words, "OR", ranked);
      found = [...found, ...more];
    }
    for (const hit of found) add(hit);
  }
  // Ordered before the cut, so settings never crowd a code symbol out of the list.
  const hits = settingsAfterCode(candidates).slice(0, limit);
  const fileAreas = areasOf(db, [...new Set(hits.filter((h) => h.kind === "file").map((h) => h.path))]);
  const symbols = hits.filter((h) => h.kind === "symbol");
  const symbolAreas = new Map(areasOfSymbols(db, layer, symbols).map((areas, i) => [symbols[i]!, areas]));
  return hits.map((hit) => {
    if (hit.kind === "dir") return hit;
    if (hit.kind === "file") return { ...hit, areas: fileAreas.get(hit.path) ?? [] };
    const areas = symbolAreas.get(hit) ?? [];
    return { ...hit, areas, lane: laneOfSymbolAreas(areas) };
  });
}

// --- symbol card ---

// A reference made inside an unnamed function is reported from the nearest named symbol around it.
const NAMED_SOURCE = "JOIN symbols src ON src.id = e.src_id JOIN symbols s ON s.id = COALESCE(src.named_id, src.id)";

/** A reference into one of the asked symbols, `target`, from the nearest named symbol around it. */
export type RefInto = SymbolRef & { id: number; target: number };

/**
 * The `kinds` references into the symbols `ids`, each from the nearest named symbol around it: a card's
 * callers and importers, and the dead-code listing's. The ids go in as one JSON array, so any number fits.
 */
export function refsInto(db: Database, ids: readonly number[], kinds: readonly string[]): RefInto[] {
  if (ids.length === 0) return [];
  const rows = db
    .query(
      `SELECT DISTINCT s.id, s.qualified_name, s.kind, s.path, e.line, e.dst_id AS target FROM edges e ${NAMED_SOURCE}
        WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN (${placeholders(kinds)}) ORDER BY s.path, e.line`,
    )
    .all(JSON.stringify(ids), ...kinds) as { id: number; qualified_name: string; kind: string; path: string; line: number | null; target: number }[];
  return rows.map((r) => ({ id: r.id, qualifiedName: r.qualified_name, kind: r.kind, path: r.path, line: r.line, target: r.target }));
}

/**
 * Why a reference is test code, as a card judges its callers: it is in a test file, or it is a
 * function or class whose own areas hold "tests" (a test placed inside a production file); null
 * for production code. A file's node is test code only by its file's lane.
 */
export function testCodeOf(inTestFile: boolean, ref: { kind: string }, areas: readonly string[]): "file" | "symbol" | null {
  if (inTestFile) return "file";
  return ref.kind !== NODE_LABELS.file && laneOfSymbolAreas(areas) === "test" ? "symbol" : null;
}

/** Groups rows by key, keeping first-seen order, each group with its distinct lines in order. */
function grouped<T>(rows: readonly T[], key: (row: T) => string, line: (row: T) => number | null): { first: T; lines: number[] }[] {
  const groups = new Map<string, { first: T; lines: Set<number> }>();
  for (const row of rows) {
    const k = key(row);
    let group = groups.get(k);
    if (group === undefined) {
      group = { first: row, lines: new Set() };
      groups.set(k, group);
    }
    const at = line(row);
    if (at !== null) group.lines.add(at);
  }
  return [...groups.values()].map((g) => ({ first: g.first, lines: [...g.lines].sort((a, b) => a - b) }));
}

const cutLines = (lines: number[]): { lines: number[]; moreLines: number } => ({ lines: lines.slice(0, ROW_LINES_MAX), moreLines: Math.max(0, lines.length - ROW_LINES_MAX) });

/** One row per referring symbol (or file), with its lines. */
function refRows(refs: readonly (SymbolRef & { id: number })[]): RefRow[] {
  return grouped(refs, (r) => String(r.id), (r) => r.line).map(({ first, lines }) => ({
    qualifiedName: first.qualifiedName,
    kind: first.kind,
    path: first.path,
    ...cutLines(lines),
  }));
}

/** A may edge's other end; `target` is the symbol the edge goes into. */
export type MayEdgeRef = { id: number; qualified_name: string; kind: string; path: string; line: number | null; edge: string; rule: string; candidates: number; target: number };

/** One row per symbol, edge kind, rule and candidate count, so no row shows a count another of its call sites does not have. */
function mayEdgeRows(refs: readonly MayEdgeRef[]): MayEdgeRow[] {
  return grouped(refs, (r) => JSON.stringify([r.id, r.edge, r.rule, r.candidates]), (r) => r.line).map(({ first, lines }) => ({
    qualifiedName: first.qualified_name,
    kind: first.kind,
    path: first.path,
    ...cutLines(lines),
    edge: first.edge,
    rule: first.rule,
    candidates: first.candidates,
    label: `may, 1 of ${first.candidates}`,
  }));
}

/** May edges into the symbols `ids`, each from the nearest named symbol around its call site; the ids go in as one JSON array. */
export function mayEdgesInto(db: Database, layer: string, ids: readonly number[]): MayEdgeRef[] {
  if (ids.length === 0) return [];
  return db
    .query(
      `SELECT s.id, s.qualified_name, s.kind, s.path, e.line, e.kind AS edge, e.rule, e.candidates, e.dst_id AS target FROM may_edges e ${NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) ORDER BY s.path, e.line`,
    )
    .all(layer, JSON.stringify(ids)) as MayEdgeRef[];
}

/** May edges out of the symbol `id` and the unnamed functions it owns, each to its target. */
function mayEdgesOutOf(db: Database, layer: string, id: number): MayEdgeRef[] {
  return db
    .query(
      `SELECT d.id, d.qualified_name, d.kind, d.path, e.line, e.kind AS edge, e.rule, e.candidates, e.dst_id AS target FROM may_edges e JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND (e.src_id = ? OR e.src_id IN (SELECT id FROM symbols WHERE named_id = ?)) ORDER BY e.line, d.path, d.qualified_name`,
    )
    .all(layer, id, id) as MayEdgeRef[];
}

type TableReaderRef = { id: number; qualified_name: string; kind: string; path: string; line: number | null; table_id: number; table_name: string };

/** The SQL test that the symbol `alias` is a table's node: a data source a statement names as a table, not the store alone. */
const isTableNode = (alias: string): string => `${alias}.kind = '${NODE_LABELS.dataSource}' AND ${alias}.signature = '${SQL_DATA.table}'`;

/** A read or a write of a table, from the nearest named symbol around its statement; `creating` on a table's creating write. */
export type TableRef = { id: number; qualifiedName: string; kind: string; path: string; line: number | null; tableId: number; table: string; creating: boolean };

/**
 * A symbol with what its language's own declaration says of it: `makes_objects` 1 on a class,
 * `constructs` 1 on a class's constructor, whose class is its container `parent_id`.
 */
export type DeclaredSymbolRow = SymbolRow & { makes_objects: number; constructs: number; parent_id: number | null };

/** The named symbols of the layer of one of `kinds`, files and unnamed functions left out, by path and line. */
export function namedSymbolsOfKinds(db: Database, layer: string, kinds: readonly string[]): DeclaredSymbolRow[] {
  return db
    .query(
      `SELECT ${SYMBOL_COLUMNS}, s.makes_objects, s.constructs, s.parent_id FROM symbols s WHERE s.layer = ? AND s.unnamed = 0 AND s.kind IN (SELECT value FROM json_each(?)) ORDER BY s.path, s.start_line, s.qualified_name`,
    )
    .all(layer, JSON.stringify(kinds)) as DeclaredSymbolRow[];
}

/** The table nodes of the layer, by name. */
export function tablesOf(db: Database, layer: string): SymbolRow[] {
  return db.query(`SELECT ${SYMBOL_COLUMNS} FROM symbols s WHERE s.layer = ? AND ${isTableNode("s")} ORDER BY s.qualified_name`).all(layer) as SymbolRow[];
}

/** Every `edge` (a read or a write) of a table in the layer, each from the nearest named symbol around its statement. */
export function tableRefs(db: Database, layer: string, edge: "reads_data" | "writes_data"): TableRef[] {
  const rows = db
    .query(
      `SELECT s.id, s.qualified_name, s.kind, s.path, e.line, t.id AS table_id, t.qualified_name AS table_name, e.hint FROM edges e ${NAMED_SOURCE} JOIN symbols t ON t.id = e.dst_id
        WHERE e.layer = ? AND e.kind = ? AND ${isTableNode("t")} ORDER BY t.qualified_name, s.path, e.line`,
    )
    .all(layer, edge) as (TableReaderRef & { hint: string | null })[];
  return rows.map((r) => ({ id: r.id, qualifiedName: r.qualified_name, kind: r.kind, path: r.path, line: r.line, tableId: r.table_id, table: r.table_name, creating: r.hint === CREATING_WRITE }));
}

/**
 * Reads of the tables the symbol `id` and the unnamed functions it owns write, each from the nearest
 * named symbol around the reading statement, the symbol itself left out.
 */
function tableReadsOf(db: Database, layer: string, id: number): TableReaderRef[] {
  return db
    .query(
      `SELECT s.id, s.qualified_name, s.kind, s.path, e.line, t.id AS table_id, t.qualified_name AS table_name FROM edges e ${NAMED_SOURCE} JOIN symbols t ON t.id = e.dst_id
        WHERE e.layer = ? AND e.kind = 'reads_data' AND s.id <> ? AND e.dst_id IN (
          SELECT w.dst_id FROM edges w JOIN symbols wt ON wt.id = w.dst_id
           WHERE w.layer = ? AND w.kind = 'writes_data' AND (w.src_id = ? OR w.src_id IN (SELECT id FROM symbols WHERE named_id = ?))
             AND ${isTableNode("wt")})
        ORDER BY t.qualified_name, s.path, s.qualified_name, e.line`,
    )
    .all(layer, id, layer, id, id) as TableReaderRef[];
}

/** One row per reader and table, so a row says through which table it was reached. */
function tableReaderRows(refs: readonly TableReaderRef[]): TableReaderRow[] {
  return grouped(refs, (r) => JSON.stringify([r.id, r.table_id]), (r) => r.line).map(({ first, lines }) => ({
    qualifiedName: first.qualified_name,
    kind: first.kind,
    path: first.path,
    ...cutLines(lines),
    table: first.table_name,
  }));
}

type SettingReadRef = { id: number; name: string; path: string; key_line: number | null; line: number | null };

/** The keys read by the symbols `ids` and the unnamed functions they own, each with the key's line and the read's line. */
function settingReadsOf(db: Database, layer: string, ids: readonly number[]): SettingReadRef[] {
  if (ids.length === 0) return [];
  return db
    .query(
      `SELECT d.id, d.qualified_name AS name, d.path, d.start_line AS key_line, e.line FROM edges e JOIN symbols src ON src.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = '${SETTING_READ_EDGE}' AND COALESCE(src.named_id, src.id) IN (${placeholders(ids)})
        ORDER BY d.path, d.qualified_name, e.line`,
    )
    .all(layer, ...ids) as SettingReadRef[];
}

/** One row per key read, with the lines it is read on. */
function settingReadRows(refs: readonly SettingReadRef[]): SettingReadRow[] {
  return grouped(refs, (r) => String(r.id), (r) => r.line).map(({ first, lines }) => ({ name: first.name, path: first.path, line: first.key_line, ...cutLines(lines) }));
}

type SettingReaderRef = { id: number; qualified_name: string; kind: string; path: string; line: number | null; key_id: number; key: string };

/**
 * Reads of the setting `id` and of every key below it, each from the nearest named symbol around the
 * read: a change to a key changes the keys it holds.
 */
function settingReadersOf(db: Database, layer: string, id: number): SettingReaderRef[] {
  return db
    .query(
      `WITH RECURSIVE held(id) AS (SELECT ? UNION SELECT k.id FROM symbols k JOIN held h ON k.parent_id = h.id WHERE k.layer = ? AND k.kind = '${NODE_LABELS.setting}')
       SELECT s.id, s.qualified_name, s.kind, s.path, e.line, d.id AS key_id, d.qualified_name AS key FROM edges e ${NAMED_SOURCE} JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = '${SETTING_READ_EDGE}' AND e.dst_id IN (SELECT id FROM held)
        ORDER BY d.qualified_name, s.path, s.qualified_name, e.line`,
    )
    .all(id, layer, layer) as SettingReaderRef[];
}

/** One row per reader and key, so a row says which key below the setting it reads. */
function settingReaderRows(refs: readonly SettingReaderRef[]): SettingReaderRow[] {
  return grouped(refs, (r) => JSON.stringify([r.id, r.key_id]), (r) => r.line).map(({ first, lines }) => ({
    qualifiedName: first.qualified_name,
    kind: first.kind,
    path: first.path,
    ...cutLines(lines),
    key: first.key,
  }));
}

type FieldAccessRef = { id: number; name: string; path: string; field_line: number | null; line: number | null };

/** The fields the symbols `ids` and the unnamed functions they own read, or write, with each field's line and the access's line. */
function fieldAccessesOf(db: Database, layer: string, ids: readonly number[], kind: string): FieldAccessRef[] {
  if (ids.length === 0) return [];
  return db
    .query(
      `SELECT d.id, d.qualified_name AS name, d.path, d.start_line AS field_line, e.line FROM edges e JOIN symbols src ON src.id = e.src_id JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = ? AND e.kind = ? AND COALESCE(src.named_id, src.id) IN (${placeholders(ids)})
        ORDER BY d.path, d.qualified_name, e.line`,
    )
    .all(layer, kind, ...ids) as FieldAccessRef[];
}

/** One row per field, with the lines it is read or written on. */
function fieldRows(refs: readonly FieldAccessRef[]): FieldRow[] {
  return grouped(refs, (r) => String(r.id), (r) => r.line).map(({ first, lines }) => ({ qualifiedName: first.name, path: first.path, line: first.field_line, ...cutLines(lines) }));
}

/** Whether the file at `path` is a test file by its lane. */
export function isTestFile(db: Database, layer: string, path: string): boolean {
  return fileRow(db, layer, path)?.lane === "test";
}

export function symbolCard(db: Database, layer: string, row: SymbolRow): SymbolCard {
  const isModule = row.kind === NODE_LABELS.file;
  const isSetting = row.kind === NODE_LABELS.setting;
  const targetIds = isModule ? (db.query("SELECT id FROM symbols WHERE layer = ? AND path = ?").all(layer, row.path) as { id: number }[]).map((r) => r.id) : [row.id];
  const callers = refsInto(db, isModule ? [row.id] : targetIds, CALL_EDGES).filter((r) => !targetIds.includes(r.id) || !isModule);
  const importers = refsInto(db, targetIds, ["imports"]).filter((r) => r.path !== row.path);
  const calleeEdges = db
    .query(
      `SELECT e.dst_name, e.kind, e.line, e.resolution, e.call_state, e.reason, e.dst_id, d.qualified_name AS target_name, d.path AS target_path
         FROM edges e LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE (e.src_id = ? OR e.src_id IN (SELECT id FROM symbols WHERE named_id = ?)) AND e.kind NOT IN ('${SETTING_READ_EDGE}', '${FIELD_READ_EDGE}', '${FIELD_WRITE_EDGE}') ORDER BY e.line`,
    )
    .all(row.id, row.id) as {
    dst_name: string;
    kind: string;
    line: number | null;
    resolution: string;
    call_state: CallState | null;
    reason: UnresolvedReason | null;
    dst_id: number | null;
    target_name: string | null;
    target_path: string | null;
  }[];
  const callees = grouped(
    calleeEdges,
    (e) => JSON.stringify([e.dst_name, e.kind, e.resolution, e.call_state, e.reason, e.dst_id]),
    (e) => e.line,
  ).map(({ first: e, lines }): CalleeRow => {
    // A resolved call with no node at its other end runs code of the symbol itself: its definition is this symbol's.
    const own = e.call_state === "resolved" && e.dst_id === null;
    return {
      name: e.dst_name,
      edge: e.kind,
      resolution: e.resolution,
      state: e.call_state,
      target: own ? { qualifiedName: row.qualified_name, path: row.path } : e.target_name === null ? null : { qualifiedName: e.target_name, path: e.target_path! },
      ...(own ? { own: 1 as const } : {}),
      ...(e.reason !== null ? { reason: e.reason } : {}),
      ...cutLines(lines),
    };
  });
  const calls = callCounts(db, row.id);
  const callerRows = refRows(callers);
  const importerRows = refRows(importers);
  // May edges are read apart and feed none of the must edge lists, counts or tests above (CODE_GRAPH.md, "Edges on proof").
  const mayCallerRows = mayEdgeRows(mayEdgesInto(db, layer, targetIds).filter((r) => !isModule || !targetIds.includes(r.id)));
  const mayCalleeRows = mayEdgeRows(mayEdgesOutOf(db, layer, row.id));
  // Table readers are reached through a table, not a call: apart from the lists, counts and tests above.
  const tableReaderList = tableReaderRows(tableReadsOf(db, layer, row.id));
  // Settings read and their readers are reached through a key, not a call: apart from the lists, counts and tests above too.
  const settingReadList = settingReadRows(settingReadsOf(db, layer, isModule ? targetIds : [row.id]));
  // A settings file holds its top keys, so its readers are those of every key in it.
  const settingReaderList = isSetting || isModule ? settingReaderRows(settingReadersOf(db, layer, row.id)) : [];
  // Fields read and written, and a field's readers and writers, are reached through an access, not a call: apart from the lists above too.
  const accessors = isModule ? targetIds : [row.id];
  const fieldReadList = fieldRows(fieldAccessesOf(db, layer, accessors, FIELD_READ_EDGE));
  const fieldWriteList = fieldRows(fieldAccessesOf(db, layer, accessors, FIELD_WRITE_EDGE));
  const isField = row.kind === NODE_LABELS.field;
  const fieldReaderList = isField ? refRows(refsInto(db, [row.id], [FIELD_READ_EDGE])) : [];
  const fieldWriterList = isField ? refRows(refsInto(db, [row.id], [FIELD_WRITE_EDGE])) : [];

  const tests = new Set<string>();
  const direct = [...callers, ...importers];
  // A test function or class placed inside a production file is test code: listed by name, and its own callers not followed.
  // The symbol's own areas are worked out with its callers', so the areas are read once per card.
  const ownSymbol = isModule ? [] : [{ path: row.path, qualifiedName: row.qualified_name }];
  const symbolAreas = areasOfSymbols(db, layer, [...direct, ...ownSymbol]);
  const productCallers: number[] = [];
  direct.forEach((ref, i) => {
    const test = testCodeOf(isTestFile(db, layer, ref.path), ref, symbolAreas[i]!);
    if (test === "file") tests.add(ref.path);
    else if (test === "symbol") tests.add(placementText(ref));
    else if (ref.kind !== NODE_LABELS.file) productCallers.push(ref.id);
  });
  for (const ref of refsInto(db, productCallers, [...CALL_EDGES, "imports"])) if (isTestFile(db, layer, ref.path)) tests.add(ref.path);

  // A key is never a reference's target (CODE_GRAPH.md, "Settings keys"), so no unresolved name may mean it.
  const unresolvedRows = isModule || isSetting
    ? []
    : (db
        .query(
          `SELECT s.qualified_name, s.kind, s.path, e.line FROM edges e ${NAMED_SOURCE}
            WHERE e.layer = ? AND e.dst_name = ? AND e.resolution = 'unresolved' AND e.kind <> 'imports' ORDER BY s.path, e.line`,
        )
        .all(layer, row.name) as { qualified_name: string; kind: string; path: string; line: number | null }[]);
  const areas = (isModule ? areasOf(db, [row.path]).get(row.path) : symbolAreas[direct.length]) ?? [];
  const lane: Lane = isModule ? (isTestFile(db, layer, row.path) ? "test" : "product") : laneOfSymbolAreas(areas);
  const concepts = conceptsOn(db, [row.path]).filter((c) => isModule || c.anchors.some((a) => a.path === row.path && (a.qualifiedName === "" || a.qualifiedName === row.qualified_name)));
  return {
    symbol: {
      kind: row.kind,
      qualifiedName: row.qualified_name,
      path: row.path,
      startLine: row.start_line,
      endLine: row.end_line,
      signature: row.signature,
      doc: row.doc,
      exported: row.exported === 1,
    },
    callers: callerRows.slice(0, CARD_LIST_MAX),
    importers: importerRows.slice(0, CARD_LIST_MAX),
    callees: callees.slice(0, CARD_LIST_MAX),
    mayCallers: mayCallerRows.slice(0, CARD_LIST_MAX),
    mayCallees: mayCalleeRows.slice(0, CARD_LIST_MAX),
    tableReaders: tableReaderList.slice(0, CARD_LIST_MAX),
    settingsRead: settingReadList.slice(0, CARD_LIST_MAX),
    settingReaders: settingReaderList.slice(0, CARD_LIST_MAX),
    fieldsRead: fieldReadList.slice(0, CARD_LIST_MAX),
    fieldsWritten: fieldWriteList.slice(0, CARD_LIST_MAX),
    fieldReaders: fieldReaderList.slice(0, CARD_LIST_MAX),
    fieldWriters: fieldWriterList.slice(0, CARD_LIST_MAX),
    more: {
      callers: Math.max(0, callerRows.length - CARD_LIST_MAX),
      importers: Math.max(0, importerRows.length - CARD_LIST_MAX),
      callees: Math.max(0, callees.length - CARD_LIST_MAX),
      mayCallers: Math.max(0, mayCallerRows.length - CARD_LIST_MAX),
      mayCallees: Math.max(0, mayCalleeRows.length - CARD_LIST_MAX),
      tableReaders: Math.max(0, tableReaderList.length - CARD_LIST_MAX),
      settingsRead: Math.max(0, settingReadList.length - CARD_LIST_MAX),
      settingReaders: Math.max(0, settingReaderList.length - CARD_LIST_MAX),
      fieldsRead: Math.max(0, fieldReadList.length - CARD_LIST_MAX),
      fieldsWritten: Math.max(0, fieldWriteList.length - CARD_LIST_MAX),
      fieldReaders: Math.max(0, fieldReaderList.length - CARD_LIST_MAX),
      fieldWriters: Math.max(0, fieldWriterList.length - CARD_LIST_MAX),
    },
    calls,
    ...(calls.unresolved > 0 ? { callsNote: callsNote(calls) } : {}),
    tests: [...tests].sort(),
    unresolved: {
      count: unresolvedRows.length,
      sample: unresolvedRows.slice(0, CARD_LIST_MAX).map((r) => ({ qualifiedName: r.qualified_name, kind: r.kind, path: r.path, line: r.line })),
    },
    concepts: concepts.map((c: Concept) => ({ name: c.name, status: c.status })),
    areas,
    lane,
  };
}

/**
 * The calls written in a symbol and in the unnamed functions it owns, by state (trustmybot/tmb#252):
 * a call in an unnamed function is that function's own, and its owner's answer sums them.
 */
export function callCounts(db: Database, id: number): CallCounts {
  const rows = db
    .query(
      `SELECT call_state AS state, count(*) AS n FROM edges
        WHERE (src_id = ? OR src_id IN (SELECT id FROM symbols WHERE named_id = ?)) AND call_state IS NOT NULL GROUP BY call_state`,
    )
    .all(id, id) as { state: CallState; n: number }[];
  return countsOf(rows);
}

/** Call counts from rows of a call state and how many calls are in it. */
export function countsOf(rows: { state: CallState; n: number }[]): CallCounts {
  const n = (state: CallState) => rows.find((r) => r.state === state)?.n ?? 0;
  return { resolved: n("resolved"), external: n("external"), unresolved: n("unresolved") };
}

/** "Unresolved calls: 3 of 10. …", for a symbol with unresolved calls. */
export function callsNote(calls: CallCounts): string {
  const total = calls.resolved + calls.external + calls.unresolved;
  return `Unresolved calls: ${calls.unresolved} of ${total}. The graph could not prove where they go; search its body by text for them.`;
}

/** The callers of a name in one call state, capped like a card's lists. */
export type CallsToState = { state: string; count: number; callers: RefRow[]; more: number };

/**
 * The calls to a name no symbol of the project defines, such as a runtime or library function:
 * how many there are, how many in each call state, and the calling symbols grouped by state.
 */
export type CallsTo = { name: string; total: number; byState: Record<string, number>; states: CallsToState[] };

// A call edge whose call state is not set, as on a kind of call the states do not cover.
const NO_CALL_STATE = "none";

/**
 * The calls in the layer to `name` that reach no project symbol, or null when there are none.
 * A member call is stored as its member's name with its receiver as the hint, so `obj.method`
 * also matches dst_name `method` with hint `obj`.
 */
function callsTo(db: Database, layer: string, name: string): CallsTo | null {
  const dot = name.lastIndexOf(".");
  const member = dot > 0 && dot < name.length - 1 ? { hint: name.slice(0, dot), name: name.slice(dot + 1) } : null;
  const rows = db
    .query(
      `SELECT s.id, s.qualified_name, s.kind, s.path, e.line, e.call_state FROM edges e ${NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IS NULL AND e.kind IN (${placeholders(CALL_EDGES)})
          AND (e.dst_name = ?${member ? " OR (e.dst_name = ? AND e.hint = ?)" : ""})
        ORDER BY s.path, e.line`,
    )
    .all(layer, ...CALL_EDGES, name, ...(member ? [member.name, member.hint] : [])) as {
    id: number;
    qualified_name: string;
    kind: string;
    path: string;
    line: number | null;
    call_state: CallState | null;
  }[];
  if (rows.length === 0) return null;
  const byStateRows = new Map<string, (SymbolRef & { id: number })[]>();
  for (const r of rows) {
    const state = r.call_state ?? NO_CALL_STATE;
    const list = byStateRows.get(state) ?? [];
    list.push({ id: r.id, qualifiedName: r.qualified_name, kind: r.kind, path: r.path, line: r.line });
    byStateRows.set(state, list);
  }
  // The known states in their usual order, then any other present, by name.
  const rank = (state: string) => {
    const at = (CALL_STATES as readonly string[]).indexOf(state);
    return at === -1 ? CALL_STATES.length : at;
  };
  const order = [...byStateRows.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const states = order.map((state): CallsToState => {
    const sites = byStateRows.get(state)!;
    const callers = refRows(sites);
    return { state, count: sites.length, callers: callers.slice(0, CARD_LIST_MAX), more: Math.max(0, callers.length - CARD_LIST_MAX) };
  });
  return { name, total: rows.length, byState: Object.fromEntries(states.map((s) => [s.state, s.count])), states };
}

/**
 * Cards for every symbol named `name` (or the file at that path), at most ten. When there is
 * none but the project calls that name, the calls to it as `callsTo`; when there is neither,
 * the nearest names the layer holds, so a guessed name points at the real one.
 */
export function lookupSymbol(
  db: Database,
  layer: string,
  name: string,
  path?: string,
): { cards: SymbolCard[]; more: number; callsTo?: CallsTo; nearest?: NearName[] } {
  const trimmed = name.trim().replace(/^\.\//, "");
  const module = moduleOf(db, layer, trimmed);
  const rows = module ? [module] : symbolsNamed(db, layer, trimmed, path);
  const answer = { cards: rows.slice(0, SYMBOL_MATCHES_MAX).map((row) => symbolCard(db, layer, row)), more: Math.max(0, rows.length - SYMBOL_MATCHES_MAX) };
  if (rows.length > 0) return answer;
  // With a path, a symbol of that name elsewhere still defines it: its calls are not to an undefined name.
  const calls = path === undefined || symbolsNamed(db, layer, trimmed).length === 0 ? callsTo(db, layer, trimmed) : null;
  if (calls !== null) return { ...answer, callsTo: calls };
  const nearest = nearestNames(db, layer, trimmed);
  return nearest.length === 0 ? answer : { ...answer, nearest };
}

// --- nearest names ---

/** A name the graph holds, offered when a lookup finds nothing. */
export type NearName = { qualifiedName: string; kind: string; path: string };

export const NEAREST_MAX = 5;
// The candidates share the query's first few letters, so the SQL index bounds them in a large repo.
const NEAR_PREFIX = 3;
const NEAR_CANDIDATES_MAX = 2000;

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * The name part of a lookup query, lower case: the last part of a qualified name (Class.method,
 * path#name), as names are short. Null for a file path (one holding a `/`, or ending in the
 * extension of a file the layer holds), whose last part is no name.
 */
function nearKey(db: Database, layer: string, query: string): string | null {
  const separated = query.split(/#|::/);
  if (separated.length === 1) {
    if (query.includes("/")) return null;
    const extension = /\.([A-Za-z]+)$/.exec(query)?.[1];
    if (extension && db.query("SELECT 1 FROM files WHERE layer = ? AND path LIKE ? LIMIT 1").get(layer, `%.${extension}`)) return null;
  }
  const key = (separated.pop() ?? "").split(".").pop()!.trim().toLowerCase();
  return key.length === 0 || /[\s/]/.test(key) ? null : key;
}

/**
 * Up to five symbols whose names are nearest `query`, from the names the layer holds; files and
 * unnamed functions left out, and with `filter`, symbols whose own areas it does not allow. A name equal
 * but for case comes first, then names that share a prefix with the query or differ by a small
 * edit, the closest first, ties by the shorter name.
 */
export function nearestNames(db: Database, layer: string, query: string, filter: AreaFilters | null = null): NearName[] {
  const key = nearKey(db, layer, query);
  if (key === null) return [];
  const prefix = key.slice(0, NEAR_PREFIX);
  // Names nearest the query's length first, so the cap drops the farthest in a large repo.
  const rows = db
    .query(
      `SELECT s.qualified_name, s.name, s.kind, s.path FROM symbols s
        WHERE s.layer = ? AND s.kind <> '${NODE_LABELS.file}' AND s.unnamed = 0
          AND s.name >= ? COLLATE NOCASE AND s.name < ? COLLATE NOCASE
        ORDER BY abs(length(s.name) - ?), s.name
        LIMIT ?`,
    )
    .all(layer, prefix, `${prefix}\u{10FFFF}`, key.length, NEAR_CANDIDATES_MAX) as { qualified_name: string; name: string; kind: string; path: string }[];
  const maxEdits = Math.max(1, Math.floor(key.length / 3));
  // Distance 0 is the name equal but for case, so it ranks first.
  const ranked: { near: NearName; distance: number; length: number }[] = [];
  for (const row of rows) {
    if (filter && !filter.symbol({ path: row.path, qualifiedName: row.qualified_name })) continue;
    const name = row.name.toLowerCase();
    const distance = editDistance(key, name);
    const sharesPrefix = name.startsWith(key) || key.startsWith(name);
    if (distance > maxEdits && !sharesPrefix) continue;
    ranked.push({ near: { qualifiedName: row.qualified_name, kind: row.kind, path: row.path }, distance, length: row.name.length });
  }
  ranked.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.length - b.length ||
      a.near.qualifiedName.localeCompare(b.near.qualifiedName) ||
      a.near.path.localeCompare(b.near.path),
  );
  return ranked.slice(0, NEAREST_MAX).map((r) => r.near);
}

// --- scope ---

/** The reason a scope gives a file that holds a table's creating write: `defines:<table>`. */
export const DEFINES_REASON = "defines";
/** The most files one table brings into a scope through its creating writes, the first by path; a table created in many migration files brings in no more. */
export const TABLE_DEFINERS_MAX = 5;

/**
 * For the tables the seeds read or write, the files that hold each table's creating write, by table
 * then path. A named seed's edges are its own and those of the unnamed functions it owns; a file's
 * are those of all the code in it. An edge to the store alone names no table, so it gives none.
 * Two queries, whatever the number of seeds or tables.
 */
function tableDefinersOf(db: Database, layer: string, seeds: readonly SymbolRow[]): { table: string; path: string }[] {
  if (seeds.length === 0) return [];
  const named = seeds.filter((row) => row.kind !== NODE_LABELS.file).map((row) => row.id);
  const files = seeds.filter((row) => row.kind === NODE_LABELS.file).map((row) => row.path);
  const tables = db
    .query(
      `SELECT DISTINCT t.id FROM edges e JOIN symbols src ON src.id = e.src_id JOIN symbols t ON t.id = e.dst_id
        WHERE e.layer = ? AND e.kind IN ('reads_data', 'writes_data') AND ${isTableNode("t")}
          AND (COALESCE(src.named_id, src.id) IN (SELECT value FROM json_each(?)) OR src.path IN (SELECT value FROM json_each(?)))`,
    )
    .all(layer, JSON.stringify(named), JSON.stringify(files)) as { id: number }[];
  if (tables.length === 0) return [];
  return db
    .query(
      `SELECT DISTINCT t.qualified_name AS "table", src.path FROM edges e JOIN symbols src ON src.id = e.src_id JOIN symbols t ON t.id = e.dst_id
        WHERE e.layer = ? AND e.kind = 'writes_data' AND e.hint = ? AND e.dst_id IN (SELECT value FROM json_each(?))
        ORDER BY t.qualified_name, src.path`,
    )
    .all(layer, CREATING_WRITE, JSON.stringify(tables.map((t) => t.id))) as { table: string; path: string }[];
}

/**
 * The files in scope for a task: seeded by the objective's search and by named anchors, widened by
 * their callers, importers and tests, and by the files that define the tables they read or write.
 */
export function scope(db: Database, layer: string, input: { objective: string; anchors: string[]; k?: number; filter?: AreaFilters | null }): ScopeResult {
  const filter = input.filter ?? null;
  const k = input.k ?? 8;
  const byPath = new Map<string, Set<string>>();
  const add = (path: string, via: string) => {
    const set = byPath.get(path) ?? new Set<string>();
    set.add(via);
    byPath.set(path, set);
  };
  const seeds: SymbolRow[] = [];
  const widen = (row: SymbolRow) => {
    seeds.push(row);
    const card = symbolCard(db, layer, row);
    const label = row.kind === NODE_LABELS.file ? row.path : row.qualified_name;
    for (const ref of card.callers) add(ref.path, `caller:${label}`);
    for (const ref of card.importers) add(ref.path, `import:${label}`);
    for (const test of card.tests) add(test, `test:${label}`);
  };

  const unresolvedAnchors: string[] = [];
  for (const anchor of input.anchors) {
    const text = anchor.trim().replace(/^\.\//, "");
    const module = moduleOf(db, layer, text);
    const file = fileRow(db, layer, text);
    if (module || file) {
      add(text, "anchor");
      if (module) widen(module);
      continue;
    }
    const hash = text.indexOf("#");
    const rows = hash > 0 ? symbolsNamed(db, layer, text.slice(hash + 1), text.slice(0, hash)) : symbolsNamed(db, layer, text);
    if (rows.length === 0) {
      unresolvedAnchors.push(anchor);
      continue;
    }
    for (const row of rows.slice(0, SYMBOL_MATCHES_MAX)) {
      add(row.path, "anchor");
      widen(row);
    }
  }

  if (input.objective.trim() !== "") {
    const hits = find(db, layer, input.objective, k, filter);
    let widened = 0;
    for (const hit of hits) {
      if (hit.kind === "dir") continue;
      add(hit.path, "search");
      if (hit.kind === "symbol" && widened < 3) {
        const row = symbolsNamed(db, layer, hit.qualifiedName, hit.path)[0];
        if (row) {
          widen(row);
          widened++;
        }
      }
    }
  }

  // A table brings in its defining files after the area filter, so the bound counts only files kept;
  // they are not widened again, so a defining file's own tables are not followed.
  const definersPerTable = new Map<string, number>();
  for (const { table, path } of tableDefinersOf(db, layer, seeds)) {
    if (filter !== null && !filter.path(path) && !byPath.get(path)?.has("anchor")) continue;
    const count = definersPerTable.get(table) ?? 0;
    if (count >= TABLE_DEFINERS_MAX) continue;
    definersPerTable.set(table, count + 1);
    add(path, `${DEFINES_REASON}:${table}`);
  }

  // Anchors are named on purpose and stay; the files they bring in are kept to the asked areas.
  const kept = [...byPath].filter(([path, via]) => filter === null || via.has("anchor") || filter.path(path));
  const areas = areasOf(db, kept.map(([path]) => path));
  const entries: ScopeFile[] = [];
  for (const [path, via] of kept) {
    const file = fileRow(db, layer, path);
    if (file) entries.push({ path, lane: file.lane, summary: file.summary, via: [...via].sort(), areas: areas.get(path) ?? [] });
  }
  const weight = (f: ScopeFile) => (f.via.includes("anchor") ? 100 : 0) + (f.via.includes("search") ? 10 : 0) + f.via.length;
  entries.sort((a, b) => weight(b) - weight(a) || a.path.localeCompare(b.path));
  const files = entries.filter((f) => f.lane !== "test");
  const tests = entries.filter((f) => f.lane === "test");
  const concepts = conceptsOn(db, files.map((f) => f.path)).map((c) => ({ name: c.name, kind: c.kind, status: c.status, statusReason: c.statusReason }));
  return { files, tests, unresolvedAnchors, concepts, draft: { files: files.map((f) => f.path), tests: tests.map((f) => f.path) } };
}

/** A named symbol of one file, with its span: what a change to the file can touch. */
export type SpanSymbol = { id: number; qualifiedName: string; kind: string; path: string; startLine: number | null; endLine: number | null };

/** A file that calls, imports or reads a symbol, and the test files that call or import that file's code. */
export type CallerFile = { path: string; tests: string[] };

/** The named symbols defined in `path`, in line order; the file itself and unnamed functions left out. */
export function symbolsInFile(db: Database, layer: string, path: string): SpanSymbol[] {
  const rows = db
    .query(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols s WHERE s.layer = ? AND s.path = ? AND s.kind <> '${NODE_LABELS.file}' AND s.unnamed = 0 ORDER BY s.start_line, s.qualified_name`,
    )
    .all(layer, path) as SymbolRow[];
  return rows.map((row) => ({ id: row.id, qualifiedName: row.qualified_name, kind: row.kind, path: row.path, startLine: row.start_line, endLine: row.end_line }));
}

/** The rows of `kinds` edges into the symbols `ids`, each from the nearest named symbol around it, in one query whatever the number of ids. */
function edgesInto(db: Database, layer: string, ids: readonly number[], kinds: readonly string[]): { target: number; id: number; path: string }[] {
  // The ids go in as one JSON array, so a file of thousands of keys stays within SQLite's bound on parameters.
  return db
    .query(
      `SELECT DISTINCT e.dst_id AS target, s.id, s.path FROM edges e ${NAMED_SOURCE}
        WHERE e.layer = ? AND e.dst_id IN (SELECT value FROM json_each(?)) AND e.kind IN (${placeholders(kinds)})`,
    )
    .all(layer, JSON.stringify(ids), ...kinds) as { target: number; id: number; path: string }[];
}

/**
 * For each of the symbols `ids`, the files outside `excluded` whose code calls, instantiates, runs,
 * sources or imports it, or reads it as a settings key, by path, each with the test files that call or
 * import that file's code that reaches it. A caller that is itself a test lists no tests of its own.
 * One query reads the callers of every symbol, and one the tests of each caller file, so a file of many
 * symbols, such as a settings file of many keys, costs no query per symbol. A symbol with no caller
 * has no entry.
 */
export function callerFilesOf(db: Database, layer: string, ids: readonly number[], excluded: ReadonlySet<string>): Map<number, CallerFile[]> {
  const result = new Map<number, CallerFile[]>();
  if (ids.length === 0) return result;
  const byTarget = new Map<number, Map<string, Set<number>>>();
  const callersByPath = new Map<string, Set<number>>();
  for (const row of edgesInto(db, layer, ids, [...CALL_EDGES, "imports", SETTING_READ_EDGE])) {
    if (excluded.has(row.path)) continue;
    const byPath = byTarget.get(row.target) ?? new Map<string, Set<number>>();
    byPath.set(row.path, (byPath.get(row.path) ?? new Set()).add(row.id));
    byTarget.set(row.target, byPath);
    callersByPath.set(row.path, (callersByPath.get(row.path) ?? new Set()).add(row.id));
  }
  const testFile = new Map<string, boolean>();
  const isTest = (path: string) => {
    if (!testFile.has(path)) testFile.set(path, isTestFile(db, layer, path));
    return testFile.get(path)!;
  };
  // Per caller file: the tests reaching each of its calling symbols, and those reaching the file's own node.
  const testsOf = new Map<string, { bySymbol: Map<number, Set<string>>; module: number | null }>();
  for (const [path, callers] of callersByPath) {
    if (isTest(path)) continue;
    // The file's own node too, so a test that imports the file covers it.
    const module = moduleOf(db, layer, path)?.id ?? null;
    const bySymbol = new Map<number, Set<string>>();
    for (const ref of edgesInto(db, layer, module === null ? [...callers] : [...callers, module], [...CALL_EDGES, "imports"])) {
      if (ref.path === path || !isTest(ref.path)) continue;
      bySymbol.set(ref.target, (bySymbol.get(ref.target) ?? new Set()).add(ref.path));
    }
    testsOf.set(path, { bySymbol, module });
  }
  for (const [target, byPath] of byTarget) {
    const files = [...byPath]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, callers]) => {
        const reached = testsOf.get(path);
        if (reached === undefined) return { path, tests: [] };
        const tests = new Set<string>();
        for (const id of reached.module === null ? callers : [...callers, reached.module]) for (const test of reached.bySymbol.get(id) ?? []) tests.add(test);
        return { path, tests: [...tests].sort() };
      });
    result.set(target, files);
  }
  return result;
}
