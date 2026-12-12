// Indexing: reads and parses one commit of the repo, resolves its references, and applies the
// whole layer in one transaction, so a read never sees half a graph. Each file is parsed once
// per blob: a later commit reparses only the files it changed.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { basename, posix } from "node:path";
import { GITATTRIBUTES, GitAttributes } from "./linguist/index.ts";
import { HEURISTICS_CONSIDER, linguist } from "./linguist/index.ts";
import { type ExtractedExport, type ExtractedSymbol, type Extraction, extractFile, fileLanguages, languageOf, leftOutRule, moduleOfLanguages, NODE_LABELS, NODE_MODULES_RULE, type SourceLanguage, signatureTerms, splitWords, symbolTerms } from "./extract.ts";
import { BASE_LAYER, dropLayer, layerNoteColumn, layerNoteText, layerRow, NAME_BASED, type ResolutionStrategy, TYPE_BASED } from "./database/index.ts";
import { commitReader, listTree, readBlobs, type TreeEntry } from "./git-source.ts";
import { type AccessAnswer, type CopyPlaces, FIELD_EDGES, LANGUAGES, type LanguageTool, languageNamed, type MadeNode, mayCandidates, REASON_NOT_STATED, type ToolAnswer, type ToolCall, type ToolField, type ToolNode, machinePlaces, type UnresolvedReason, unreadLanguage, type Whose } from "./languages/index.ts";
import { loadParsers, type Parsers } from "./loader.ts";
import { ImportConfig, isImportConfigPath } from "./import-config.ts";
import { type CallCounts, countsOf } from "./lookups.ts";
import { type Candidate, type CallState, callState, NAME_ONLY_EDGES, PROOF_ONLY_EDGES, type ResolvedTarget, Resolver, shortName } from "./resolve.ts";
import { fileSummary, isReadme, readmeSummary } from "./summary.ts";
import { recheckAreas, recheckConcepts, testFilesOf } from "./knowledge/index.ts";
import { type CopySearch, findCopy } from "./tooling/index.ts";

/** Bumped whenever extraction changes what it returns, so cached parses and built layers are redone. */
export const EXTRACTOR_VERSION = 125;
/** Files larger than this are kept as files and not parsed. */
export const MAX_PARSE_BYTES = 1_000_000;
/** Why a minified bundle has no symbols: by design, so the doctor does not count it as a problem. */
export const MINIFIED = "minified; not parsed";
/** Why a file over MAX_PARSE_BYTES has no symbols: by design, so the doctor does not count it as a problem. */
export const TOO_LARGE = `larger than ${MAX_PARSE_BYTES} bytes; not parsed`;
const MAX_ERROR_CHARS = 200;

export type BuildStats = {
  layer: string;
  commit: string;
  files: number;
  parsed: number;
  reused: number;
  symbols: number;
  edges: number;
  unresolved: number;
  /**
   * The unresolved calls by why they have no target (CODE_GRAPH.md, "The three states of a call
   * site"), most first; a call whose language states no reason is counted as not stated.
   */
  unresolvedCalls: UnresolvedCallCount[];
  /** The calls written in the layer by state, resolved, external and unresolved; a reference that is no call is in none. */
  calls: CallCounts;
  /** Imports that name the repo's own code and resolve to no file; an installed package's import is not one (trustmybot/tmb#147). */
  unresolvedImports: number;
  /** Functions and methods, unnamed ones included. */
  functions: number;
  /** Files in a language code-graph parses that could not be parsed; each is in the graph with its reason. */
  notParsed: number;
  /** What the graph does not read: code in languages code-graph has no module for, and files left out by rule (trustmybot/tmb#234). */
  notRead: NotRead;
  /** The resolution strategy the layer was asked to be built by (trustmybot/tmb#311). */
  strategy: ResolutionStrategy;
  /** Why a language was resolved by name although type-based resolution was asked for, and what a checker's answers rest on that the reader should know; null when neither. */
  strategyNote: string | null;
  /** The parts of the strategy note the user can act on (NoteKind "actionable"), in its order; null when none is. */
  actionableNote: string | null;
  /** What a type-based layer was built with (BuiltWithRecord, as JSON); null for a layer built by name-based resolution. */
  builtWith: string | null;
};

/** Files of a commit the graph does not read, with counts, most first. */
export type NotRead = {
  /** Files of each programming language code-graph has no module for; they are in the graph as files, with no symbols. */
  languages: { name: string; files: number }[];
  /** Files each rule leaves out of the graph altogether, such as dist/ or lockfiles. */
  leftOut: { rule: string; files: number }[];
  /** Statements a language's parser could not read, each of which gave no edge; absent when there are none. */
  statements?: number;
};

export const NOTHING_UNREAD: NotRead = { languages: [], leftOut: [] };

/** How many unresolved calls of a layer have one reason, or state none. */
export type UnresolvedCallCount = { reason: UnresolvedReason | typeof REASON_NOT_STATED; calls: number };

/** A layer's unresolved calls by reason, most first, then by name; a call with no reason counts as not stated. A call is counted once, on its first row. */
export function unresolvedCallsOf(db: Database, layer: string): UnresolvedCallCount[] {
  const rows = db.query("SELECT reason, count(*) AS n FROM edges WHERE layer = ? AND call_state = 'unresolved' GROUP BY reason").all(layer) as { reason: UnresolvedReason | null; n: number }[];
  return sortedCounts(new Map(rows.map((r) => [r.reason ?? REASON_NOT_STATED, r.n]))).map(([reason, calls]) => ({ reason: reason as UnresolvedCallCount["reason"], calls }));
}

/** A layer's calls by state (CODE_GRAPH.md, "The three states of a call site"); a call is counted once, on its first row, which alone carries its state. */
export function callsOf(db: Database, layer: string): CallCounts {
  return countsOf(db.query("SELECT call_state AS state, count(*) AS n FROM edges WHERE layer = ? AND call_state IS NOT NULL GROUP BY call_state").all(layer) as { state: CallState; n: number }[]);
}

/** Counts, most first, then by name. */
const sortedCounts = (counts: Map<string, number>): [string, number][] => [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

/** The layer's stored counts of what it does not read. */
export function parseNotRead(text: string | null | undefined): NotRead {
  if (text === null || text === undefined) return NOTHING_UNREAD;
  try {
    const value = JSON.parse(text) as Partial<NotRead>;
    return { languages: value.languages ?? [], leftOut: value.leftOut ?? [], ...(value.statements ? { statements: value.statements } : {}) };
  } catch {
    return NOTHING_UNREAD;
  }
}

/** The node labels that are functions. */
export const FUNCTION_KINDS: ReadonlySet<string> = new Set<string>([NODE_LABELS.function, NODE_LABELS.method]);

type FilePlan = {
  entry: TreeEntry;
  /** The languages Linguist's rules leave the file (trustmybot/tmb#154): one when they settle it. */
  languages: string[];
  lang: SourceLanguage | null;
  extraction: Extraction | null;
  error: string | null;
  summary: string;
};

const dirOf = (file: string): string => {
  const dir = posix.dirname(file);
  return dir === "" ? "." : dir;
};

function cachedParse(db: Database, blob: string, lang: string): { extraction: Extraction | null; error: string | null } | null {
  const row = db.query("SELECT extraction, error FROM parsed WHERE blob = ? AND lang = ? AND extractor = ?").get(blob, lang, EXTRACTOR_VERSION) as {
    extraction: string | null;
    error: string | null;
  } | null;
  if (row === null) return null;
  return { extraction: row.extraction === null ? null : (JSON.parse(row.extraction) as Extraction), error: row.error };
}

function parseOne(parsers: Parsers, entry: TreeEntry, lang: SourceLanguage, text: string): { extraction: Extraction | null; error: string | null } {
  try {
    const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(parsers, entry.path, lang, text);
    return {
      extraction: {
        symbols,
        edges,
        ...(exports && exports.length > 0 ? { exports } : {}),
        ...(statementsNotRead ? { statementsNotRead } : {}),
        ...(shapes && shapes.length > 0 ? { shapes } : {}),
      },
      error: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { extraction: null, error: message.slice(0, MAX_ERROR_CHARS) };
  }
}

/** The Linguist attributes the `.gitattributes` files of a commit's tree give its paths (trustmybot/tmb#154). */
export function commitAttributes(repoDir: string, tree: readonly TreeEntry[]): GitAttributes {
  const files = tree.filter((e) => e.path === GITATTRIBUTES || e.path.endsWith(`/${GITATTRIBUTES}`));
  if (files.length === 0) return new GitAttributes(new Map());
  const texts = readBlobs(repoDir, files.map((e) => e.blob));
  return new GitAttributes(new Map(files.flatMap((e) => (texts.has(e.blob) ? [[e.path, texts.get(e.blob)!] as const] : []))));
}

/** Reads and parses every file of `commit`, reusing the parse of each blob seen before. */
async function planCommit(
  db: Database,
  repoDir: string,
  commit: string,
): Promise<{
  plans: FilePlan[];
  readmes: Map<string, string>;
  configs: Map<string, string>;
  parsed: number;
  reused: number;
  leftOut: Map<string, number>;
  attributes: GitAttributes;
  /** Every file path of the commit, those left out by rule included. */
  treeFiles: Set<string>;
}> {
  const leftOut = new Map<string, number>();
  const tree = listTree(repoDir, commit);
  const attributes = commitAttributes(repoDir, tree);
  const entries = tree.filter((entry) => {
    const rule = leftOutRule(entry.path, attributes.of(entry.path));
    if (rule !== null) leftOut.set(rule, (leftOut.get(rule) ?? 0) + 1);
    return rule === null;
  });
  const waiting = new Set<string>();
  const needText: string[] = [];
  const needStart: string[] = [];
  const plans: FilePlan[] = [];
  const readmes = new Map<string, string>();
  let reused = 0;
  for (const entry of entries) {
    // A file whose language its text decides (a script with no known name, a `.h` header) waits for its text.
    let headless = false;
    const languages = fileLanguages(
      entry.path,
      () => {
        headless = true;
        return "";
      },
      attributes.of(entry.path),
    );
    const lang = headless ? null : moduleOfLanguages(entry.path, languages);
    if (headless) waiting.add(entry.path);
    const cached = lang !== null ? cachedParse(db, entry.blob, lang) : null;
    if (cached) reused++;
    plans.push({ entry, languages: headless ? [] : languages, lang, extraction: cached?.extraction ?? null, error: cached?.error ?? null, summary: "" });
    const parseable = entry.size <= MAX_PARSE_BYTES;
    const wantsText =
      parseable && ((lang !== null && !cached) || headless || isReadme(entry.path) || /\.(md|markdown)$/i.test(entry.path) || isImportConfigPath(entry.path));
    if (wantsText) needText.push(entry.blob);
    // A file too large to parse still has its language: Linguist reads its start (HEURISTICS_CONSIDER).
    else if (headless) needStart.push(entry.blob);
  }
  const texts = readBlobs(repoDir, needText);
  const starts = readBlobs(repoDir, needStart);
  const configs = new Map<string, string>();
  for (const { entry } of plans) {
    const text = isImportConfigPath(entry.path) ? texts.get(entry.blob) : undefined;
    if (text !== undefined) configs.set(entry.path, text);
  }
  for (const plan of plans) {
    const text = texts.get(plan.entry.blob) ?? starts.get(plan.entry.blob)?.slice(0, HEURISTICS_CONSIDER) ?? null;
    if (waiting.has(plan.entry.path)) {
      plan.languages = fileLanguages(plan.entry.path, text === null ? null : () => text, attributes.of(plan.entry.path));
      plan.lang = moduleOfLanguages(plan.entry.path, plan.languages);
      const cached = plan.lang !== null ? cachedParse(db, plan.entry.blob, plan.lang) : null;
      if (cached) {
        reused++;
        plan.extraction = cached.extraction;
        plan.error = cached.error;
      }
    }
  }
  // Only the grammars of the files this commit parses anew are loaded (trustmybot/tmb#157).
  const toParse = plans.filter((p) => p.lang !== null && p.extraction === null && p.error === null && p.entry.size <= MAX_PARSE_BYTES);
  const parsers = await loadParsers(toParse.map((p) => p.lang as SourceLanguage));
  let parsed = 0;
  const cache = db.prepare("INSERT OR REPLACE INTO parsed (blob, lang, extractor, extraction, error) VALUES (?, ?, ?, ?, ?)");
  for (const plan of plans) {
    const text = texts.get(plan.entry.blob) ?? null;
    if (plan.lang !== null && plan.extraction === null && plan.error === null) {
      if (plan.entry.size > MAX_PARSE_BYTES) {
        plan.error = TOO_LARGE;
      } else if (text !== null && languageNamed(plan.lang)?.minified?.(text) === true) {
        // A minified bundle stays a file of the graph, counted and found by path, but adds no symbol.
        plan.error = MINIFIED;
        cache.run(plan.entry.blob, plan.lang, EXTRACTOR_VERSION, null, MINIFIED);
      } else if (text !== null) {
        const result = parseOne(parsers, plan.entry, plan.lang, text);
        plan.extraction = result.extraction;
        plan.error = result.error;
        parsed++;
        cache.run(plan.entry.blob, plan.lang, EXTRACTOR_VERSION, result.extraction === null ? null : JSON.stringify(result.extraction), result.error);
      }
    }
    const moduleDoc = plan.extraction?.symbols.find((s) => s.kind === NODE_LABELS.file)?.doc ?? null;
    plan.summary = fileSummary(plan.entry.path, moduleDoc, text);
    if (isReadme(plan.entry.path) && text !== null) readmes.set(dirOf(plan.entry.path), readmeSummary(text));
  }
  return { plans, readmes, configs, parsed, reused, leftOut, attributes, treeFiles: new Set(tree.map((e) => e.path)) };
}

/**
 * How a part of the strategy note ends when its languages' edges come from name-based resolution
 * because their checker gave none; a part that does not end so is something the checker's answers
 * rest on.
 */
export const NAME_BASED_FALLBACK = ", so name-based resolution";

/**
 * The kind of a part of a layer's note, set where the part is written (CODE_GRAPH.md, "Where a
 * language's tool comes from"): "actionable" when its cause is on this machine or in this repo and the
 * user can change it, such as a language tool that is missing, cannot run or failed, a user's copy
 * passed over, or what a tool reports through its `note` (OpenedTool); "informational" when it states
 * a fact no user can change, such as a language code-graph has no language tool for.
 */
export type NoteKind = "actionable" | "informational";

/** A layer's note as its columns hold it (layerNoteColumn): the parts of every kind, and the parts the user can act on; each null when it has none. */
type LayerNote = { note: string | null; actionableNote: string | null };

/** The note of parts written in order, each part kept whole, so a reader never has to split prose to get it back. */
function layerNote(parts: readonly { kind: NoteKind; text: string }[]): LayerNote {
  return { note: layerNoteColumn(parts.map((p) => p.text)), actionableNote: layerNoteColumn(parts.filter((p) => p.kind === "actionable").map((p) => p.text)) };
}

/**
 * The tools' answers for the calls of a commit, by the call's place in the layer's list of edges;
 * why a language had none; what the tools were built with (BuiltWithRecord, as JSON), null
 * when no tool was asked; and the files' plans with the nodes the tools made (MadeNode), absent when
 * they made none.
 */
/**
 * A tool's answer for an access of a field (AccessAnswer), by symbol rows: the fields it reaches and
 * the accessors it runs instead.
 */
type FieldAccess = { fields: readonly number[]; accessors: readonly number[] };

/** `accesses` holds, by the edge's row, each access of a field a tool answered; an access no tool answered is the resolver's. */
type ToolEdges = LayerNote & { answers: Map<number, ToolAnswer>; accesses: Map<number, FieldAccess>; builtWith: string | null; plans?: FilePlan[] };

/** A node a tool made in a file, beside the parser's (MadeNode). */
export type AddedNode = Extract<MadeNode, { path: string }>;

/**
 * A file's extraction with the nodes its tool made (CODE_GRAPH.md, "Type-based resolution per
 * language"): each renamed symbol, by its index, takes its new name and kind on its own lines; each
 * added node is a new symbol after the file's own, in the file, so no symbol of the parser moves.
 */
export function madeExtraction(extraction: Extraction, renames: ReadonlyMap<number, { name: string; kind: "function" | "method" }>, added: readonly AddedNode[]): Extraction {
  const symbols = extraction.symbols.map((s, i) => {
    const rename = renames.get(i);
    return rename === undefined ? s : { ...s, qualified_name: rename.name, kind: rename.kind };
  });
  const file = extraction.symbols.findIndex((s) => s.kind === NODE_LABELS.file);
  for (const node of added) {
    symbols.push({
      kind: node.kind,
      qualified_name: node.name,
      signature: node.signature,
      doc: "",
      start_line: node.start,
      end_line: node.end,
      body_hash: "",
      exported: 0,
      ...(file >= 0 ? { parent: file } : {}),
    });
  }
  return { ...extraction, symbols };
}

/** An answer with each node it names, by its row in the layer's list of symbols, moved to its new row. */
function movedAnswer(answer: ToolAnswer, row: (old: number) => number): ToolAnswer {
  if ("call" in answer) return answer;
  const move = ([first, ...more]: readonly [number, ...number[]]) => [row(first), ...more.map(row)] as [number, ...number[]];
  const may = answer.may === undefined ? {} : { may: answer.may.map((g) => ({ rule: g.rule, nodes: move(g.nodes) })) };
  return "nodes" in answer ? { nodes: move(answer.nodes), ...may } : { ...notResolved(answer), ...may };
}

/** An answer that is neither resolved nor a call's mark, without its may edges: its state, and an unresolved one's reason when it states one. */
const notResolved = (answer: Extract<ToolAnswer, { state: string }>): ToolAnswer =>
  answer.state === "unresolved" && answer.reason !== undefined ? { state: "unresolved", reason: answer.reason } : { state: answer.state };

const NO_TOOL_EDGES: ToolEdges = { answers: new Map(), accesses: new Map(), note: null, actionableNote: null, builtWith: null };

/**
 * What a type-based layer was built with (CODE_GRAPH.md: a type-based graph is stale when the checker or the
 * installed packages change, trustmybot/tmb#325; "Where a language's tool comes from",
 * trustmybot/tmb#392): for each tool asked for a language of the layer, by its name, whose copy it
 * was (or that none was found) and where it is, the tool as it reported itself (or why it is
 * missing), a digest of the installed packages it read, and the places it read them from, which a
 * later read reads again.
 */
export type BuiltWithRecord = Record<
  string,
  { whose: Whose | "missing"; path: string | null; tool: string; packages: string; places: string[]; helper?: { key: string; source: string; builtBy: string } }
>;

/**
 * One tool's entry of a BuiltWithRecord, made now, with the copy the find order found; with the
 * helper code-graph builds to run it, when it needs one (CODE_GRAPH.md, "Go's helper is built once"): its
 * key, its source and the tool that builds it.
 */
function builtWithEntry(tool: LanguageTool, repoDir: string, places: readonly string[], found: CopySearch, copyPlaces: CopyPlaces): BuiltWithRecord[string] {
  const sorted = [...new Set(places)].sort();
  const copy = "missing" in found ? { whose: "missing" as const, path: null, tool: `missing: ${found.missing}` } : { whose: found.whose, path: found.path, tool: found.version };
  const packages = "missing" in found ? "" : tool.builtWith(repoDir, sorted, found, copyPlaces).packages;
  const helper = "missing" in found ? null : (tool.helper?.(found, copyPlaces.stateDir) ?? null);
  return {
    ...copy,
    packages: createHash("sha256").update(packages).digest("hex"),
    places: sorted,
    ...(helper === null ? {} : { helper: { key: helper.key, source: helper.source, builtBy: helper.builtBy } }),
  };
}

/** The record as stored: its tools in the order of their names, so one record is one text. */
const recordText = (record: BuiltWithRecord): string => JSON.stringify(Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b))));

/**
 * Whether what a type-based layer was built with is what it would be built with now: each tool it
 * records is the same copy, found by the same order, reporting the same version, with the same
 * helper, and finds the same installed packages at the same places. A
 * layer that records nothing, as one built before it was recorded, is not; nor is one that names a
 * tool code-graph no longer has. `places` are the machine's places the copies are found in and the
 * helpers kept in, as the build was given them (BuildOptions.places); machinePlaces() when not given.
 */
export function stillBuiltWith(repoDir: string, recorded: string | null, places: CopyPlaces = machinePlaces()): boolean {
  if (recorded === null) return false;
  let record: BuiltWithRecord;
  try {
    record = JSON.parse(recorded) as BuiltWithRecord;
  } catch {
    return false;
  }
  const tools = new Map(LANGUAGES.flatMap((language) => (language.tool ? [[language.tool.name, language.tool] as const] : [])));
  for (const [name, entry] of Object.entries(record)) {
    const tool = tools.get(name);
    if (tool === undefined) return false;
    const now = builtWithEntry(tool, repoDir, entry.places, findCopy(tool.copy, places), places);
    if (now.whose !== entry.whose || now.path !== entry.path || now.tool !== entry.tool || now.packages !== entry.packages) return false;
    if (JSON.stringify(now.helper ?? null) !== JSON.stringify(entry.helper ?? null)) return false;
  }
  return true;
}

/** One file's symbols and edges, at their places in the layer's lists, in the order applyLayer writes them. */
function* layerRows(plans: readonly FilePlan[]): Generator<{ plan: FilePlan; extraction: Extraction; symbolOffset: number; edgeOffset: number }> {
  let symbolOffset = 0;
  let edgeOffset = 0;
  for (const plan of plans) {
    if (!plan.extraction) continue;
    yield { plan, extraction: plan.extraction, symbolOffset, edgeOffset };
    symbolOffset += plan.extraction.symbols.length;
    edgeOffset += plan.extraction.edges.length;
  }
}

/** A node's own name: the last part of its qualified name. */
const ownName = (qualifiedName: string): string => qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1);

/**
 * Whether a symbol goes to the language tools as a node a call may land on: not a file, an unnamed
 * node or one nothing reaches, and not a field, since no call targets a field; a field kept in
 * would share a name and lines with its accessor or a method, so the call's declaration would fit
 * two nodes.
 */
export function isToolNode(s: ExtractedSymbol): boolean {
  return s.kind !== NODE_LABELS.file && s.kind !== NODE_LABELS.field && s.unnamed !== 1 && s.reach !== "none";
}

/**
 * Type-based resolution (trustmybot/tmb#311): each language's own checker answers for the calls
 * of its files. A language with no checker, and one whose checker cannot run in this repo, keeps
 * the edges of name-based resolution, and the note says so. Read before the layer is written, so no write waits on the tool.
 */
async function toolEdges(repoDir: string, commit: string, plans: readonly FilePlan[], configs: ReadonlyMap<string, string>, attributes: GitAttributes, copyPlaces: CopyPlaces): Promise<ToolEdges> {
  const present = new Set(plans.filter((p) => p.extraction !== null && p.lang !== null).map((p) => p.lang as SourceLanguage));
  const tools = new Map<LanguageTool, SourceLanguage[]>();
  for (const language of LANGUAGES) if (language.tool) tools.set(language.tool, [...(tools.get(language.tool) ?? []), language.name]);
  const notes: { kind: NoteKind; text: string }[] = [];
  const actionable = (text: string) => notes.push({ kind: "actionable", text });
  // A settings format holds no code: no call of it waits on a tool.
  const toolless = [...present].filter((lang) => languageNamed(lang)?.tool === undefined && languageNamed(lang)?.keysOnly !== 1).sort();
  if (toolless.length > 0) notes.push({ kind: "informational", text: `${toolless.join(", ")}: no language tool${NAME_BASED_FALLBACK}` });
  const answers = new Map<number, ToolAnswer>();
  const accesses = new Map<number, FieldAccess>();
  const builtWith: BuiltWithRecord = {};
  // The nodes the tools made, by the plan of their file: renames by the symbol's index, and added nodes.
  const renames = new Map<FilePlan, Map<number, { name: string; kind: "function" | "method" }>>();
  const added = new Map<string, AddedNode[]>();
  for (const [tool, langs] of tools) {
    if (!langs.some((lang) => present.has(lang))) continue;
    // The copy of the tool, in the one find order; the layer records whose it was.
    const found = findCopy(tool.copy, copyPlaces);
    if ("missing" in found) {
      actionable(`${langs.join(", ")}: ${tool.name} cannot run (${found.missing})${NAME_BASED_FALLBACK}`);
      // A tool that is missing is recorded too: once a copy is found, the layer is stale.
      builtWith[tool.name] = builtWithEntry(tool, repoDir, [], found, copyPlaces);
      continue;
    }
    if (found.note !== undefined) actionable(`${langs.join(", ")}: ${tool.name}: ${found.note}`);
    const opened = await tool.open(repoDir, found, loadParsers, copyPlaces);
    if ("unavailable" in opened) {
      actionable(`${langs.join(", ")}: ${tool.name} cannot run (${opened.unavailable})${NAME_BASED_FALLBACK}`);
      // A tool that could not run is recorded too: once it can, the layer is stale.
      builtWith[tool.name] = builtWithEntry(tool, repoDir, [], found, copyPlaces);
      continue;
    }
    const mine = new Set(langs);
    // Every file of the tool's languages at the commit, so the tool sees what an import names;
    // installed packages are not the repo's and are left to the tool.
    const tree = listTree(repoDir, commit);
    const read = commitReader(repoDir, tree);
    const parsed = tree.filter((e) => e.size <= MAX_PARSE_BYTES && leftOutRule(e.path) !== NODE_MODULES_RULE);
    // A file Linguist could put in one of the tool's languages by its name is read, and kept when its text puts it there.
    const names = new Set(langs.flatMap((lang) => languageNamed(lang)?.linguist ?? []));
    const entries = parsed.filter((e) => tool.reads?.(e.path) !== true && fileLanguages(e.path, null, attributes.of(e.path)).some((name) => names.has(name)));
    // The other files the tool reads, such as its settings files, beside the project's.
    const extra = parsed.filter((e) => tool.reads?.(e.path) === true && !configs.has(e.path));
    const blobs = readBlobs(repoDir, [...entries, ...extra].map((e) => e.blob));
    const files = new Map<string, string>();
    for (const e of entries) {
      const text = blobs.get(e.blob);
      if (text !== undefined && mine.has(languageOf(e.path, () => text, attributes.of(e.path)) ?? "")) files.set(e.path, text);
    }
    const toolConfigs = new Map(configs);
    for (const e of extra) {
      const text = blobs.get(e.blob);
      if (text !== undefined) toolConfigs.set(e.path, text);
    }
    const nodes: ToolNode[] = [];
    const nodeRows: number[] = [];
    const nodeRefs: { plan: FilePlan; symbol: number }[] = [];
    const calls: ToolCall[] = [];
    const callRows: number[] = [];
    const fields: ToolField[] = [];
    const fieldRows: number[] = [];
    const fieldAccesses: ToolCall[] = [];
    const accessRows: number[] = [];
    for (const { plan, extraction, symbolOffset, edgeOffset } of layerRows(plans)) {
      if (plan.lang === null || !mine.has(plan.lang)) continue;
      const file = plan.entry.path;
      extraction.symbols.forEach((s, i) => {
        if (s.kind === NODE_LABELS.field) {
          const at = s.qualified_name.lastIndexOf(".");
          fields.push({ path: file, holder: s.qualified_name.slice(0, Math.max(0, at)), name: ownName(s.qualified_name) });
          fieldRows.push(symbolOffset + i);
        }
        if (!isToolNode(s)) return;
        nodes.push({ path: file, name: ownName(s.qualified_name), start: s.start_line, end: s.end_line });
        nodeRows.push(symbolOffset + i);
        nodeRefs.push({ plan, symbol: i });
      });
      extraction.edges.forEach((edge, i) => {
        if (FIELD_EDGES.has(edge.kind) && edge.pos !== undefined) {
          fieldAccesses.push({ path: file, pos: edge.pos, name: edge.dst_name });
          accessRows.push(edgeOffset + i);
        }
        if (edge.call !== 1 || edge.pos === undefined) return;
        calls.push({ path: file, pos: edge.pos, name: edge.dst_name, ...(edge.inMacro === 1 ? { inMacro: true as const } : {}) });
        callRows.push(edgeOffset + i);
      });
    }
    let answered: ToolAnswer[] | { unavailable: string };
    const places: string[] = [];
    let accessAnswers: readonly AccessAnswer[] = [];
    try {
      answered = await opened.answer(
        { files, configs: toolConfigs, read, nodes, calls, fields, accesses: fieldAccesses },
        (text) => actionable(`${langs.join(", ")}: ${tool.name}: ${text}`),
        (more) => places.push(...more),
        (nodes) => {
          for (const node of nodes) {
            if ("node" in node) {
              const ref = nodeRefs[node.node]!;
              renames.set(ref.plan, (renames.get(ref.plan) ?? new Map()).set(ref.symbol, { name: node.name, kind: node.kind }));
            } else added.set(node.path, [...(added.get(node.path) ?? []), node]);
          }
        },
        (given) => {
          accessAnswers = given;
        },
      );
    } catch (error) {
      actionable(`${langs.join(", ")}: ${tool.name} failed (${(error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS)})${NAME_BASED_FALLBACK}`);
      continue;
    } finally {
      builtWith[tool.name] = builtWithEntry(tool, repoDir, places, found, copyPlaces);
    }
    if ("unavailable" in answered) {
      // Recorded above with the places it read: once it can run, the layer is stale.
      actionable(`${langs.join(", ")}: ${tool.name} cannot run (${answered.unavailable})${NAME_BASED_FALLBACK}`);
      continue;
    }
    answered.forEach((answer, i) => {
      const may =
        "may" in answer && answer.may !== undefined && answer.may.length > 0
          ? { may: answer.may.map(({ rule, nodes: [first, ...more] }) => ({ rule, nodes: [nodeRows[first]!, ...more.map((n) => nodeRows[n]!)] as const })) }
          : {};
      if ("nodes" in answer) {
        const [first, ...more] = answer.nodes;
        answers.set(callRows[i]!, { nodes: [nodeRows[first]!, ...more.map((n) => nodeRows[n]!)], ...may });
      } else if ("state" in answer) answers.set(callRows[i]!, { ...notResolved(answer), ...may });
      else answers.set(callRows[i]!, answer);
    });
    accessAnswers.forEach((answer, i) => {
      if (i < accessRows.length) accesses.set(accessRows[i]!, { fields: answer.fields.map((f) => fieldRows[f]!), accessors: answer.accessors.map((n) => nodeRows[n]!) });
    });
  }
  const note = layerNote(notes);
  if (renames.size === 0 && added.size === 0) return { answers, accesses, ...note, builtWith: recordText(builtWith) };
  // Each added node follows its file's own symbols, so a later file's symbols move down by the nodes added before them.
  const moves: { from: number; by: number }[] = [];
  let by = 0;
  const made = plans.map((plan) => plan);
  for (const { plan, symbolOffset } of layerRows(plans)) {
    moves.push({ from: symbolOffset, by });
    const mine = added.get(plan.entry.path) ?? [];
    const renamed = renames.get(plan);
    if (mine.length === 0 && renamed === undefined) continue;
    made[plans.indexOf(plan)] = { ...plan, extraction: madeExtraction(plan.extraction!, renamed ?? new Map(), mine) };
    by += mine.length;
  }
  const row = (old: number): number => old + moves.findLast((m) => m.from <= old)!.by;
  for (const [edge, answer] of answers) answers.set(edge, movedAnswer(answer, row));
  for (const [edge, access] of accesses) accesses.set(edge, { fields: access.fields.map(row), accessors: access.accessors.map(row) });
  return { answers, accesses, ...note, builtWith: recordText(builtWith), plans: made };
}

function ancestorsOf(dir: string): string[] {
  const out: string[] = [];
  for (let d = dir; d !== "."; d = dirOf(d)) out.push(d);
  out.push(".");
  return out;
}

const dataSourceKey = (kind: string, name: string): string => `${kind}\u0000${name}`;

/**
 * The layer's data sources (CODE_GRAPH.md, "Data sources"): one node of each kind and name its
 * edges reach, in no file and in nothing, its kind as its signature and its name ('' for a store
 * the code does not name). Returns each one's id by dataSourceKey.
 */
function writeDataSources(db: Database, layer: string, edges: readonly Extraction["edges"][number][]): Map<string, number> {
  const insert = db.prepare("INSERT INTO symbols (layer, path, kind, qualified_name, name, signature, doc, exported, unnamed) VALUES (?, '', ?, ?, ?, ?, '', 0, 0)");
  const insertFts = db.prepare("INSERT INTO symbols_fts (symbol_id, layer, terms, doc) VALUES (?, ?, ?, '')");
  const ids = new Map<string, number>();
  for (const edge of edges) {
    if (edge.data === undefined) continue;
    const key = dataSourceKey(edge.data, edge.dst_name);
    if (ids.has(key)) continue;
    const id = Number(insert.run(layer, NODE_LABELS.dataSource, edge.dst_name, edge.dst_name, edge.data).lastInsertRowid);
    insertFts.run(id, layer, `${splitWords(edge.dst_name)} ${splitWords(edge.data)}`);
    ids.set(key, id);
  }
  return ids;
}

/**
 * The table shapes the layer's statements state (CODE_GRAPH.md, "A database's entity-relationship
 * diagram"), each with its file and line, in tables of their own: a column is no symbol and a
 * foreign key is no edge, so no lookup of nodes and edges counts them.
 */
function writeShapes(db: Database, layer: string, plans: readonly FilePlan[]): void {
  const insertShape = db.prepare("INSERT INTO table_shapes (layer, path, line, op, table_name, reshapes) VALUES (?, ?, ?, ?, ?, ?)");
  const insertColumn = db.prepare("INSERT INTO shape_columns (shape_id, layer, ordinal, name, type, not_null, primary_key) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertForeign = db.prepare("INSERT INTO shape_foreign_keys (shape_id, layer, ordinal, columns, referred_table, referred) VALUES (?, ?, ?, ?, ?, ?)");
  for (const plan of plans) {
    for (const shape of plan.extraction?.shapes ?? []) {
      const reshapes = shape.op === "alter" && shape.reshapes ? 1 : 0;
      const id = Number(insertShape.run(layer, plan.entry.path, shape.line, shape.op, shape.table, reshapes).lastInsertRowid);
      shape.columns.forEach((c, i) => insertColumn.run(id, layer, i, c.name, c.type, c.notnull ? 1 : 0, c.primary ? 1 : 0));
      shape.foreign.forEach((f, i) => insertForeign.run(id, layer, i, JSON.stringify(f.columns), f.table, JSON.stringify(f.referred)));
    }
  }
}

/** Writes one whole layer, replacing what it held. */
function applyLayer(
  db: Database,
  layer: string,
  commit: string,
  plans: FilePlan[],
  readmeByDir: Map<string, string>,
  configs: Map<string, string>,
  leftOut: Map<string, number>,
  strategy: ResolutionStrategy,
  byTool: ToolEdges,
  treeFiles: ReadonlySet<string>,
): Omit<BuildStats, "parsed" | "reused"> {
  dropLayer(db, layer);
  const dirFiles = new Map<string, number>();
  for (const plan of plans) {
    for (const dir of ancestorsOf(dirOf(plan.entry.path))) dirFiles.set(dir, (dirFiles.get(dir) ?? 0) + 1);
  }
  const insertDir = db.prepare("INSERT INTO dirs (layer, path, parent, depth, summary, summary_source, file_count) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertDirFts = db.prepare("INSERT INTO dirs_fts (layer, path, terms, summary) VALUES (?, ?, ?, ?)");
  for (const [dir, count] of dirFiles) {
    const summary = readmeByDir.get(dir) ?? "";
    insertDir.run(layer, dir, dir === "." ? null : dirOf(dir), dir === "." ? 0 : dir.split("/").length, summary, summary ? "readme" : "none", count);
    insertDirFts.run(layer, dir, splitWords(dir), summary);
  }

  const insertFile = db.prepare(
    "INSERT INTO files (layer, path, dir, lang, blob, size, lane, summary, summary_source, parse_error, language, language_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertFileFts = db.prepare("INSERT INTO files_fts (layer, path, terms, summary) VALUES (?, ?, ?, ?)");
  type Pending = { file: string; symbolIndex: number; edge: Extraction["edges"][number] };
  const candidates: Candidate[] = [];
  const pending: Pending[] = [];
  const symbolRows: { file: string; s: Extraction["symbols"][number]; offset: number }[] = [];
  const exports = new Map<string, ExtractedExport[]>();
  let statementsNotRead = 0;
  // A file's lane is the "tests" area's answer, its patterns included, so every layer agrees with the area.
  const testFiles = testFilesOf(db, plans.map((plan) => plan.entry.path));
  for (const plan of plans) {
    const file = plan.entry.path;
    const source = plan.summary === "" ? "none" : plan.extraction ? "header" : "heading";
    // A file Linguist's rules leave as one of several languages has none: it is never guessed.
    const language = plan.languages.length === 1 ? (plan.languages[0] as string) : null;
    const languageType = language === null ? null : (linguist().languages.get(language)?.type ?? null);
    insertFile.run(layer, file, dirOf(file), plan.lang, plan.entry.blob, plan.entry.size, testFiles.has(file) ? "test" : "product", plan.summary, source, plan.error, language, languageType);
    insertFileFts.run(layer, file, `${splitWords(file)} ${splitWords(basename(file))}`, plan.summary);
    if (!plan.extraction) continue;
    if (plan.extraction.exports) exports.set(file, plan.extraction.exports);
    statementsNotRead += plan.extraction.statementsNotRead ?? 0;
    const offset = symbolRows.length;
    for (const s of plan.extraction.symbols) {
      // An unnamed function is no reference's target: nothing names it. Nor is a function no call names.
      // A settings key goes to the resolver only as a read's target, never a call's: a key named `type`
      // must not hide the builtin.
      if (s.unnamed !== 1 && s.reach !== "none") {
        const parent = s.reach === "nested" && s.parent !== undefined ? plan.extraction.symbols[s.parent] : undefined;
        candidates.push({
          id: symbolRows.length,
          path: file,
          kind: s.kind,
          qualified_name: s.qualified_name,
          line: s.start_line,
          ...(s.reach ? { reach: s.reach } : {}),
          ...(parent ? { within: [parent.start_line, parent.end_line] as [number, number] } : {}),
          ...(s.parent !== undefined ? { parent: offset + s.parent } : {}),
          ...(s.makesObjects === 1 ? { makesObjects: 1 as const } : {}),
          ...(s.bases ? { bases: s.bases } : {}),
          ...(s.fields ? { fields: s.fields } : {}),
        });
      }
      symbolRows.push({ file, s, offset });
    }
    for (const edge of plan.extraction.edges) pending.push({ file, symbolIndex: offset + edge.src, edge });
  }

  const insertSymbol = db.prepare(
    "INSERT INTO symbols (layer, path, kind, qualified_name, name, signature, doc, start_line, end_line, exported, parent_id, unnamed, named_id, lang, makes_objects, constructs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertSymbolFts = db.prepare("INSERT INTO symbols_fts (symbol_id, layer, terms, doc, signature) VALUES (?, ?, ?, ?, ?)");
  // A symbol's container and owner come before it in its file's list, so their ids are known.
  const ids: number[] = [];
  let functions = 0;
  for (const { file, s, offset } of symbolRows) {
    const parentId = s.parent === undefined ? null : ids[offset + s.parent]!;
    const namedId = s.unnamed === 1 && s.owner !== undefined ? ids[offset + s.owner]! : null;
    const id = Number(
      insertSymbol.run(
        layer,
        file,
        s.kind,
        s.qualified_name,
        shortName(s.kind, s.qualified_name),
        s.signature,
        s.doc,
        s.start_line,
        s.end_line,
        s.exported,
        parentId,
        s.unnamed === 1 ? 1 : 0,
        namedId,
        s.lang ?? "",
        s.makesObjects === 1 ? 1 : 0,
        s.constructs === 1 ? 1 : 0,
      ).lastInsertRowid,
    );
    // Unnamed functions stay out of search by name and by meaning.
    if (s.unnamed !== 1) insertSymbolFts.run(id, layer, symbolTerms(s.kind, s.qualified_name, file), s.doc, signatureTerms(s.signature));
    if (FUNCTION_KINDS.has(s.kind)) functions++;
    ids.push(id);
  }
  const sources = writeDataSources(db, layer, pending.map((p) => p.edge));
  writeShapes(db, layer, plans);
  const notParsed = plans.filter((plan) => plan.lang !== null && plan.extraction === null).length;

  // A name written as a call in a macro's input that its language's tool does not answer as a call is
  // dropped (CODE_GRAPH.md, "Inside a macro, the tool says what is a call"). With no tool to ask, it
  // is an unresolved call, and no edge is made from it.
  const dropped = (edge: Extraction["edges"][number], index: number): boolean => {
    const answer = edge.inMacro === 1 ? byTool.answers.get(index) : undefined;
    return answer !== undefined && "call" in answer && answer.call === false;
  };
  const resolver = new Resolver(
    candidates,
    // A name in a macro's input is resolved by no name rule: only the checker resolves it.
    pending.flatMap(({ file, edge }) => (edge.inMacro === 1 ? [] : [{ from: file, edge }])),
    new ImportConfig(configs),
    exports,
    treeFiles,
  );
  const insertEdge = db.prepare(
    "INSERT INTO edges (layer, src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertMayEdge = db.prepare("INSERT INTO may_edges (layer, src_id, dst_id, kind, line, pos, candidates, rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  let unresolved = 0;
  let written = 0;
  // Each field edge stored, by its source, kind, target and line: repeated accesses on one line are one edge.
  const fieldEdges = new Set<string>();
  const fieldEdge = (src: number, kind: string, dst: number, edge: Extraction["edges"][number], provenance: ResolutionStrategy): void => {
    const key = `${src}\u0000${kind}\u0000${dst}\u0000${edge.line}`;
    if (fieldEdges.has(key)) return;
    fieldEdges.add(key);
    written++;
    const call = kind === "calls";
    insertEdge.run(layer, ids[src]!, ids[dst]!, edge.dst_name, kind, "exact", edge.line, edge.pos ?? null, edge.hint, call ? "resolved" : null, provenance, null);
  };
  pending.forEach(({ file, symbolIndex, edge }, index) => {
    if (dropped(edge, index)) return;
    const access = FIELD_EDGES.has(edge.kind) ? byTool.accesses.get(index) : undefined;
    if (access !== undefined) {
      // The tool's answer decides an access it answered: each field it reaches, and each accessor it
      // runs instead, a property's method, as a call (CODE_GRAPH.md, "Edges on proof").
      for (const dst of access.fields) fieldEdge(symbolIndex, edge.kind, dst, edge, TYPE_BASED);
      for (const dst of access.accessors) fieldEdge(symbolIndex, "calls", dst, edge, TYPE_BASED);
      return;
    }
    if (FIELD_EDGES.has(edge.kind)) {
      const proof = resolver.resolve(file, edge);
      if (proof !== null) fieldEdge(symbolIndex, edge.kind, proof.dst, edge, NAME_BASED);
      return;
    }
    if (PROOF_ONLY_EDGES.has(edge.kind)) {
      // Made by the resolver alone, and only on proof: a read it cannot tie to a node is no edge.
      const proof = resolver.resolve(file, edge);
      if (proof === null) return;
      written++;
      insertEdge.run(layer, ids[symbolIndex]!, ids[proof.dst]!, edge.dst_name, edge.kind, proof.how, edge.line, edge.pos ?? null, edge.hint, null, NAME_BASED, null);
      return;
    }
    written++;
    if (edge.data !== undefined) {
      // An edge to a data source ends at the layer's one node of its kind and name; its hint is its
      // detail, such as CREATING_WRITE.
      insertEdge.run(layer, ids[symbolIndex]!, sources.get(dataSourceKey(edge.data, edge.dst_name))!, edge.dst_name, edge.kind, "exact", edge.line, null, edge.hint, null, NAME_BASED, null);
      return;
    }
    // A call its language's tool answered takes the tool's answer, and nothing else (trustmybot/tmb#311).
    const answer = byTool.answers.get(index);
    const targets = answer !== undefined && "nodes" in answer ? answer.nodes : null;
    // A call proven to run code of the named symbol it is written in is resolved with no edge: its
    // target is its own symbol, and no edge goes from a symbol to itself (CODE_GRAPH.md, "A call
    // proven to run code of its own named symbol is resolved, with no edge"). Its resolution is
    // 'exact', as its target was found, with no node at the edge's other end.
    const own = answer !== undefined && "call" in answer && answer.call === "own";
    // A call the language's own rules prove goes to a symbol of its file has an edge to it (ExtractedEdge.target).
    const proven: ResolvedTarget | null = edge.target === undefined ? null : { dst: symbolIndex - edge.src + edge.target, how: "exact" };
    const unasked = edge.inMacro === 1 && answer === undefined;
    const target: ResolvedTarget | null = unasked ? null : answer === undefined ? (proven ?? resolver.resolve(file, edge)) : targets !== null ? { dst: targets[0], how: "exact" } : null;
    if (!target && !own && !NAME_ONLY_EDGES.has(edge.kind)) unresolved++;
    // A call written in a function records its state; any other reference has none (trustmybot/tmb#252).
    const state = unasked
      ? "unresolved"
      : answer !== undefined
        ? "state" in answer
          ? answer.state
          : "resolved"
        : edge.call === 1
          ? callState(resolver, file, edge, target)
          : null;
    // The edge's provenance: the resolver that made it, stored in the column `strategy`.
    const provenance = answer === undefined ? NAME_BASED : TYPE_BASED;
    // Why an unresolved call has no target, as its tool states it: on that call's row alone, never a target.
    const reason = state === "unresolved" && answer !== undefined && "state" in answer && answer.state === "unresolved" ? (answer.reason ?? null) : null;
    insertEdge.run(layer, ids[symbolIndex]!, target ? ids[target.dst]! : null, edge.dst_name, edge.kind, target ? target.how : own ? "exact" : "unresolved", edge.line, edge.pos ?? null, edge.hint, state, provenance, reason);
    // A call that can go to more than one node has an edge to each (trustmybot/tmb#344): one row per
    // further edge, at the call's place. The call is one call in one state, so its state is on its
    // first row alone, and every count of calls counts it once.
    for (const dst of targets?.slice(1) ?? []) {
      insertEdge.run(layer, ids[symbolIndex]!, ids[dst]!, edge.dst_name, edge.kind, "exact", edge.line, edge.pos ?? null, edge.hint, null, provenance, null);
    }
    // The call's may edges, in their own table so no count of must edges counts one (CODE_GRAPH.md,
    // "Edges on proof"): one row per candidate of each rule, at the call's place, each with the call's number of candidates.
    if (answer !== undefined && "may" in answer && answer.may !== undefined) {
      const candidates = mayCandidates(answer.may);
      for (const group of answer.may) for (const dst of group.nodes) insertMayEdge.run(layer, ids[symbolIndex]!, ids[dst]!, edge.kind, edge.line, edge.pos ?? null, candidates, group.rule);
    }
  });
  const unresolvedImports = resolver.unresolvedImports;
  const unread = new Map<string, number>();
  for (const plan of plans) {
    const language = plan.lang === null ? unreadLanguage(plan.languages, plan.entry.path) : null;
    if (language !== null) unread.set(language, (unread.get(language) ?? 0) + 1);
  }
  const notRead: NotRead = {
    languages: sortedCounts(unread).map(([name, files]) => ({ name, files })),
    leftOut: sortedCounts(leftOut).map(([rule, files]) => ({ rule, files })),
    ...(statementsNotRead > 0 ? { statements: statementsNotRead } : {}),
  };
  const stats = {
    layer,
    commit,
    files: plans.length,
    symbols: ids.length + sources.size,
    edges: written,
    unresolved,
    unresolvedCalls: unresolvedCallsOf(db, layer),
    calls: callsOf(db, layer),
    unresolvedImports,
    functions,
    notParsed,
    notRead,
    strategy,
    strategyNote: layerNoteText(byTool.note),
    actionableNote: layerNoteText(byTool.actionableNote),
    builtWith: byTool.builtWith,
  };
  db.run(
    "INSERT INTO layers (layer, commit_sha, extractor, built_at, files, symbols, edges, unresolved, unresolved_imports, functions, not_parsed, not_read, strategy, strategy_note, actionable_note, built_with) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
    layer,
    commit,
    EXTRACTOR_VERSION,
    new Date().toISOString(),
    stats.files,
    stats.symbols,
    stats.edges,
    stats.unresolved,
    stats.unresolvedImports,
    stats.functions,
    stats.notParsed,
    JSON.stringify(notRead),
    strategy,
    byTool.note,
    byTool.actionableNote,
    byTool.builtWith,
    ],
  );
  return stats;
}

export type BuildOptions = {
  force?: boolean;
  /**
   * The resolution strategy, from the repo's `graph_resolution` setting (resolutionStrategyOf, whose
   * default is type-based). A caller that names none, such as a check of name-based resolution,
   * gets name-based.
   */
  strategy?: ResolutionStrategy;
  /**
   * The machine's places of the program that builds the graph: the PATH and state folder its language
   * tools are found in and their helpers kept in, and its name, which its messages and the built-in
   * tests area name. machinePlaces() when not given, as the code-graph command builds.
   */
  places?: CopyPlaces;
};

/**
 * Indexes the repo at `commit` into `layer`, replacing it in one step, unless the layer is
 * already at `commit`, built by this extractor by the strategy asked, and `force` is not set. A base
 * layer then re-checks every concept. `options.places` (machinePlaces() when not given) are where the
 * language tools are found and their helpers kept, and the program the build names itself as.
 */
export async function buildLayer(db: Database, repoDir: string, commit: string, layer: string, options: BuildOptions = {}): Promise<BuildStats> {
  const { plans, readmes: readmeByDir, configs, parsed, reused, leftOut, attributes, treeFiles } = await planCommit(db, repoDir, commit);
  // Name-based, not DEFAULT_RESOLUTION_STRATEGY: a caller that names no strategy gets name-based resolution, so the edges-right check judges it on its own; the callers that read settings apply graph_resolution.
  const strategy = options.strategy ?? NAME_BASED;
  const places = options.places ?? machinePlaces();
  const byTool = strategy === TYPE_BASED ? await toolEdges(repoDir, commit, plans, configs, attributes, places) : NO_TOOL_EDGES;
  const stats = db
    .transaction(() => {
      // Another process may have applied this very commit while this one parsed: keep its layer.
      const current = layerRow(db, layer);
      if (
        options.force !== true &&
        current !== null &&
        current.commit_sha === commit &&
        current.extractor === EXTRACTOR_VERSION &&
        current.strategy === strategy &&
        current.built_with === byTool.builtWith
      ) {
        return {
          layer,
          commit,
          files: current.files,
          symbols: current.symbols,
          edges: current.edges,
          unresolved: current.unresolved,
          unresolvedCalls: unresolvedCallsOf(db, layer),
          calls: callsOf(db, layer),
          unresolvedImports: current.unresolved_imports,
          functions: current.functions,
          notParsed: current.not_parsed,
          notRead: parseNotRead(current.not_read),
          strategy,
          strategyNote: layerNoteText(current.strategy_note),
          actionableNote: layerNoteText(current.actionable_note),
          builtWith: current.built_with,
        };
      }
      const applied = applyLayer(db, layer, commit, byTool.plans ?? plans, readmeByDir, configs, leftOut, strategy, byTool, treeFiles);
      if (layer === BASE_LAYER) {
        recheckConcepts(db, { repoDir, commit });
        recheckAreas(db, commit, places.program);
      }
      return applied;
    })
    .immediate();
  return { ...stats, parsed, reused };
}
