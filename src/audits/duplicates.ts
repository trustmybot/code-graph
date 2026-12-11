// The duplicates listing: named symbols that share a short name across files, or a signature once
// parameter names are set aside, so a planner can find copies of a helper without knowing their names.
// It only reads the graph; files and unnamed functions are left out, as find leaves them out.
import type { Database } from "bun:sqlite";
import { FUNCTION_KINDS } from "../build.ts";
import { symbolAreaFilter } from "../knowledge/index.ts";
import { NODE_LABELS } from "../languages/index.ts";

export const DUPLICATE_BY = ["name", "signature"] as const;
export type DuplicateBy = (typeof DUPLICATE_BY)[number];

/** The symbol kinds the `kind` option takes: every kind but a file. */
export const DUPLICATE_KINDS: readonly string[] = Object.values(NODE_LABELS).filter((kind) => kind !== NODE_LABELS.file);

export const DUPLICATES_LIMIT = 20;
export const DUPLICATES_LIMIT_MAX = 100;
/** The most members a group lists; the rest are counted in `more`. */
export const DUPLICATE_MEMBERS_MAX = 20;

export type DuplicateMember = { qualifiedName: string; kind: string; path: string; startLine: number | null; endLine: number | null };

/**
 * One group of copies: by name, the short name shared within a kind family (functions and methods are
 * one family, each other kind its own); by signature, the normalized signature.
 */
export type DuplicateGroup = { by: DuplicateBy; key: string; family?: string; count: number; members: DuplicateMember[]; more: number };

export type DuplicatesOptions = {
  /** One way to group; both when left out, name groups first. */
  by?: DuplicateBy;
  /** Only symbols of this kind. */
  kind?: string;
  /** The smallest group listed; 2 when left out. */
  min?: number;
  /** Only members in this area and those nested in it. */
  area?: string;
  /** Leave out members in these areas. */
  skipAreas?: string[];
  limit?: number;
  offset?: number;
};

export type DuplicatesResult = { groups: DuplicateGroup[]; total: number; offset: number; more: number };

/** A kind the listing does not know: names the kinds it takes. */
export class UnknownKindError extends Error {
  constructor(readonly kind: string) {
    super(`no symbol kind ${kind}; pass one of ${DUPLICATE_KINDS.join(", ")}`);
  }
}

/** `lang` is the symbol's own language, or its file's when it stores none, as the build stores only a differing one. */
type SymbolRow = DuplicateMember & { name: string; signature: string; lang: string };

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
const OPENERS = "([{<";
const CLOSERS = ")]}>";

/** Whether the `>` or `=` at `i` belongs to an arrow (`=>`, `->`) or a comparison rather than a bracket or a default. */
const isArrowEnd = (text: string, i: number): boolean => text[i] === ">" && (text[i - 1] === "=" || text[i - 1] === "-");

/** The text split at the commas outside any bracket. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (OPENERS.includes(c)) depth++;
    else if (CLOSERS.includes(c) && !isArrowEnd(text, i)) depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/** The index of the first `char` outside any bracket, or -1; `=` of `=>`, `==`, `<=` and the like does not count. */
function topLevelIndex(text: string, char: ":" | "="): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (OPENERS.includes(c)) depth++;
    else if (CLOSERS.includes(c) && !isArrowEnd(text, i)) depth = Math.max(0, depth - 1);
    else if (c === char && depth === 0) {
      if (char === "=" && (text[i + 1] === ">" || text[i + 1] === "=" || "=!<>".includes(text[i - 1] ?? ""))) continue;
      return i;
    }
  }
  return -1;
}

/** The index of the `)` that closes the `(` at `open`, counting parentheses only, or -1. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Languages that write a parameter's name before its type with no colon between, as `x int`. */
const NAME_FIRST_LANGUAGES = new Set(["go"]);

/** One parameter with its name set aside: its type, or `_` for an untyped one; and whether it had a type. */
function normalizeParameter(parameter: string, lang: string): { text: string; typed: boolean } {
  const equals = topLevelIndex(parameter, "=");
  const declared = (equals === -1 ? parameter : parameter.slice(0, equals)).trim();
  const colon = topLevelIndex(declared, ":");
  if (colon !== -1) {
    const namePart = declared.slice(0, colon).trim();
    const prefix = /^(\.\.\.|\*\*|\*)/u.exec(namePart)?.[1] ?? "";
    return { text: `${prefix}${namePart.endsWith("?") ? "?" : ""}${declared.slice(colon + 1).trim()}`, typed: true };
  }
  const tokens = declared.split(" ");
  if (tokens.length === 1) {
    const bare = /^(\.\.\.|\*\*|\*)?([A-Za-z_$][\w$]*)$/u.exec(declared);
    // A bare name is untyped; anything else, such as `&self` or a lone `*`, is kept as written.
    return bare === null ? { text: declared, typed: false } : { text: `${bare[1] ?? ""}_`, typed: false };
  }
  if (NAME_FIRST_LANGUAGES.has(lang)) return { text: tokens.slice(1).join(" "), typed: true };
  // `int count` or `const char *name`: the last word is the name; its pointer or reference marks stay with the type.
  const last = /^([*&]*)(.*)$/u.exec(tokens.at(-1)!)!;
  if (!IDENTIFIER.test(last[2]!)) return { text: declared, typed: true };
  return { text: `${tokens.slice(0, -1).join(" ")}${last[1]}`, typed: true };
}

/** The return part after the parameter list, without the `=>`, `{` or `:` that opens a body, a type predicate's parameter named `_`. */
function normalizeReturn(rest: string): string {
  let text = rest.trim();
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(/\s*(=>|\{|:|;)$/u, "").trim();
  }
  const predicate = /^:\s*(asserts\s+)?([A-Za-z_$][\w$]*)(\s+is\s+.+)?$/u.exec(text);
  if (predicate !== null && (predicate[1] !== undefined || predicate[3] !== undefined) && predicate[2] !== "this") {
    return `: ${predicate[1] ?? ""}_${predicate[3] ?? ""}`;
  }
  return text;
}

/**
 * The signature with its declaration head and parameter names set aside, keeping parameter types and
 * the return part, whitespace collapsed: `function isRecord(v: unknown): v is Record<string, unknown>`
 * and `const asTable = (x: unknown): x is Record<string, unknown> =>` both give
 * `(unknown): _ is Record<string, unknown>`. A signature whose parameter list does not close is kept
 * as written. Null when it has no parameter list, as a class or a field, or no type at all, as `()` or
 * `(a, b)`, which would group unrelated code.
 */
export function normalizeSignature(signature: string, lang = ""): string | null {
  const text = signature.replace(/\s+/gu, " ").trim();
  let open = text.indexOf("(");
  if (open === -1) return null;
  let close = closingParen(text, open);
  if (close === -1) return text;
  // A group followed by a name and another group is a receiver, as Go's `func (r *R) Name(x int)`.
  const receiver = /^\s*[A-Za-z_$][\w$]*\s*\(/u.exec(text.slice(close + 1));
  if (receiver !== null) {
    open = close + receiver[0].length;
    close = closingParen(text, open);
    if (close === -1) return text;
  }
  const parameters = splitTopLevel(text.slice(open + 1, close)).map((parameter) => normalizeParameter(parameter, lang));
  const returned = normalizeReturn(text.slice(close + 1));
  if (returned === "" && !parameters.some((parameter) => parameter.typed)) return null;
  const list = `(${parameters.map((parameter) => parameter.text).join(", ")})`;
  if (returned === "") return list;
  return returned.startsWith(":") ? `${list}${returned}` : `${list} ${returned}`;
}

/** Functions and methods are one family, so a helper copied as a method still groups with the function; any other kind is its own. */
const familyOf = (kind: string): string => (kind === NODE_LABELS.method ? NODE_LABELS.function : kind);

function namedSymbols(db: Database, layer: string, kind: string | undefined): SymbolRow[] {
  const byKind = kind === undefined ? "" : " AND s.kind = ?";
  const params = kind === undefined ? [layer] : [layer, kind];
  return db
    .query(
      `SELECT s.qualified_name AS qualifiedName, s.kind, s.path, s.start_line AS startLine, s.end_line AS endLine, s.name, s.signature,
              CASE WHEN s.lang <> '' THEN s.lang ELSE coalesce(f.lang, '') END AS lang
         FROM symbols s LEFT JOIN files f ON f.layer = s.layer AND f.path = s.path
        WHERE s.layer = ? AND s.kind <> '${NODE_LABELS.file}' AND s.unnamed = 0${byKind}
         ORDER BY s.path, s.start_line, s.qualified_name`,
    )
    .all(...params) as SymbolRow[];
}

/** The rows by `keyOf`, a null key left out. */
function bucket(rows: readonly SymbolRow[], keyOf: (row: SymbolRow) => string | null): Map<string, SymbolRow[]> {
  const buckets = new Map<string, SymbolRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const held = buckets.get(key);
    if (held === undefined) buckets.set(key, [row]);
    else held.push(row);
  }
  return buckets;
}

const member = (row: SymbolRow): DuplicateMember => ({ qualifiedName: row.qualifiedName, kind: row.kind, path: row.path, startLine: row.startLine, endLine: row.endLine });

/** Groups by count, most first, then by key. */
const byCountThenKey = (a: DuplicateGroup, b: DuplicateGroup): number => b.count - a.count || a.key.localeCompare(b.key) || (a.family ?? "").localeCompare(b.family ?? "");

/**
 * Groups of named symbols that look like copies: by `name`, the same short name in one kind family
 * defined in two or more files; by `signature`, functions and methods with the same normalized
 * signature (normalizeSignature).
 * Name groups come before signature groups, each sorted by count, most first; each lists at most
 * DUPLICATE_MEMBERS_MAX members and counts the rest. Throws UnknownKindError or UnknownAreaError.
 */
export function duplicates(db: Database, layer: string, options: DuplicatesOptions = {}): DuplicatesResult {
  if (options.kind !== undefined && !DUPLICATE_KINDS.includes(options.kind)) throw new UnknownKindError(options.kind);
  const min = Math.max(options.min ?? 2, 2);
  const limit = Math.min(Math.max(options.limit ?? DUPLICATES_LIMIT, 1), DUPLICATES_LIMIT_MAX);
  const offset = Math.max(options.offset ?? 0, 0);
  const inAreas = symbolAreaFilter(db, layer, { area: options.area, skip: options.skipAreas });
  const rows = namedSymbols(db, layer, options.kind);
  // The area filter reads each symbol's areas, so it runs only on the members of a would-be group.
  const kept = (members: SymbolRow[]): SymbolRow[] => (inAreas === null ? members : members.filter((row) => inAreas({ path: row.path, qualifiedName: row.qualifiedName })));
  const group = (by: DuplicateBy, key: string, members: SymbolRow[], family?: string): DuplicateGroup => ({
    by,
    key,
    ...(family === undefined ? {} : { family }),
    count: members.length,
    members: members.slice(0, DUPLICATE_MEMBERS_MAX).map(member),
    more: Math.max(members.length - DUPLICATE_MEMBERS_MAX, 0),
  });
  const groups: DuplicateGroup[] = [];
  if (options.by !== "signature") {
    const named: DuplicateGroup[] = [];
    const inFiles = (members: SymbolRow[]) => new Set(members.map((row) => row.path)).size;
    for (const [key, candidates] of bucket(rows, (row) => `${familyOf(row.kind)}\u0000${row.name}`)) {
      if (candidates.length < min || inFiles(candidates) < 2) continue;
      const members = kept(candidates);
      if (members.length < min || inFiles(members) < 2) continue;
      const [family, name] = key.split("\u0000") as [string, string];
      named.push(group("name", name, members, family));
    }
    groups.push(...named.sort(byCountThenKey));
  }
  if (options.by !== "name") {
    const signed: DuplicateGroup[] = [];
    // Only functions and methods have a parameter list; a type alias's parentheses, as `(typeof X)[number]`, are not one.
    const callable = rows.filter((row) => FUNCTION_KINDS.has(row.kind));
    for (const [key, candidates] of bucket(callable, (row) => normalizeSignature(row.signature, row.lang))) {
      if (candidates.length < min) continue;
      const members = kept(candidates);
      if (members.length >= min) signed.push(group("signature", key, members));
    }
    groups.push(...signed.sort(byCountThenKey));
  }
  const page = groups.slice(offset, offset + limit);
  return { groups: page, total: groups.length, offset, more: Math.max(groups.length - offset - page.length, 0) };
}
