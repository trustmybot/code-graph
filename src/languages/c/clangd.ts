// Type-based resolution for C and C++ (trustmybot/tmb#355): clangd makes the edges of the graph's
// calls. It asks the compiler; it does not imitate it. C and C++ share it: one run reads both, and a
// file's language is what the compile database's command for it says, not its ending.
//
// clangd reads the repo as the project's compile database says (CODE_GRAPH.md, "C and C++ without
// the project's compile database"): `compile_commands.json` at the repo's root, else in `build/`,
// where clangd looks for it beside the code. With none, or a partial one, type-based resolution does not run: an
// entry that is not one clangd can read, or one whose file is not on disk, is a database the
// project did not finish, and clangd would guess the commands it lacks.
//
// Which files are asked: each file the database compiles, first, with its own command; then each
// header those files include, which clangd reads with the command of a file that includes it. A
// file of neither kind, such as another platform's source, gets no command from the database, so
// clangd would guess one, and its calls are unresolved.
//
// For each call the built-in parser found, clangd is asked which symbol the name at the call's
// position refers to, from its syntax tree alone (its `textDocument/symbolInfo`, which never
// guesses by text). Inside a macro, the parser cannot see what the macro makes of its input, so
// clangd's answer is all there is: a name it does not answer is unresolved. The symbol is:
// - resolved, when its definition, else its declaration, is in the repo and one node of the graph fits
//   it by place: of its name, in its file, the innermost over its line. A construction, which names
//   a class, resolves to the class: clangd answers a class name, or a constructor, whose class is the
//   outermost node of the name around the constructor's declaration (C++ [class.ctor]: a
//   constructor is named by its class's name);
// - external, when it is declared and defined outside the repo: the system's headers;
// - unresolved, otherwise: no answer, more than one symbol, an answer for a name other than the
//   call's, a declaration with no node (a function the repo declares and never defines), or an
//   error clangd reports at the call ("An answer given on an error is no answer").
//
// A C++ call of a virtual member function through an object, a pointer or a reference also gets a may
// edge, rule "override", to each method of the repo that overrides it below the receiver's static
// class (overridesOf): clangd's `textDocument/implementation` gives the overriders, its type
// hierarchy the classes. C has no virtual function, so its answers are as before.
//
// Each file asked is also asked for its document symbols (`textDocument/documentSymbol`): the
// functions a macro's expansion defines, which the parser cannot see, are nodes by the rule in
// macro-functions.ts. A clangd that tags no symbol a definition adds none, and the note says so.
//
// clangd runs with no background index, so it writes nothing into the repo, and with no
// `--query-driver`, so it runs no compiler of the repo's. The copy of clangd is the one the find
// order finds (tool-copy.ts); with none, type-based resolution for C and C++ cannot run, and name-based resolution makes
// the edges.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { atLeast, versionNumbers } from "../tool-kit.ts";
import type { BuiltWith, LanguageTool, MadeNode, OpenedTool, ToolAnswer, ToolCall, ToolInput, ToolRelease } from "../contract.ts";
import { type DocumentSymbol, macroFunctions, type ParserNode } from "./macro-functions.ts";

const UNRESOLVED: ToolAnswer = { state: "unresolved" };
const EXTERNAL: ToolAnswer = { state: "external" };

/** Where clangd looks for the project's compile database beside the code: the folder, then its `build/`. */
export const DATABASE_PLACES = ["compile_commands.json", "build/compile_commands.json"] as const;

/** clangd's flags: no index written to disk, no driver of the repo run, no checks beside the compiler's. */
const CLANGD_FLAGS = ["--background-index=false", "--clang-tidy=false", "--header-insertion=never", "--pch-storage=memory", "--log=error"];

/** The longest one file's answers may take, in milliseconds. */
const FILE_TIMEOUT_MS = 300_000;

/** One entry of the database, as clangd reads it (JSON Compilation Database). */
type DatabaseEntry = { directory: string; file: string; arguments?: string[]; command?: string };

/** The language a command compiles its file in. */
export type Dialect = "c" | "cpp";

/** The database's files in the repo, by path, with the language each one's command says. */
export type Database = { folder: string; files: Map<string, Dialect> };

/** Splits a shell command line the way the database's `command` is written (POSIX shell words). */
export function shellWords(command: string): string[] {
  const out: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && i + 1 < command.length) {
      word += command[++i];
      inWord = true;
    } else if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      word += command.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? command.length : end;
      inWord = true;
    } else if (ch === '"') {
      i++;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1]!)) i++;
        word += command[i++];
      }
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) out.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) out.push(word);
  return out;
}

/** The C++ endings clang's driver compiles as C++ (clang's types.def): the rest it compiles as C. */
const CPP_ENDINGS = new Set(["cc", "cp", "cxx", "cpp", "c++", "cppm", "ixx", "hh", "hpp", "hxx", "h++", "C", "CC", "CPP", "CXX", "C++", "ii", "mm", "M"]);

/** The language a command compiles its file in (clang's driver): the last `-x` before it, else a C++ driver (`clang++`, `g++`, `c++`), else the ending. */
export function dialectOf(argv: readonly string[], file: string): Dialect {
  let x: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-x" && i + 1 < argv.length) x = argv[++i];
    else if (a.startsWith("-x") && a.length > 2) x = a.slice(2);
  }
  if (x !== undefined) return x.startsWith("c++") || x.startsWith("objective-c++") ? "cpp" : "c";
  const driver = path.basename(argv[0] ?? "");
  if (/\+\+/.test(driver) || argv.includes("--driver-mode=g++")) return "cpp";
  const ending = file.slice(file.lastIndexOf(".") + 1);
  return CPP_ENDINGS.has(ending) ? "cpp" : "c";
}

/**
 * The project's compile database for the repo, or why there is none to use: none at its places, or
 * a partial one, whose entries clangd cannot all read or whose files are not all on disk.
 */
export function findDatabase(repoDir: string): Database | { unavailable: string } {
  const root = realpathSync(repoDir);
  const place = DATABASE_PLACES.find((p) => existsSync(path.join(root, p)));
  if (place === undefined) return { unavailable: `no compile database: no ${DATABASE_PLACES.join(" or ")} in the repo` };
  const file = path.join(root, place);
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { unavailable: `the compile database ${place} is partial: it is not JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!Array.isArray(entries) || entries.length === 0) return { unavailable: `the compile database ${place} is partial: it holds no entry` };
  const files = new Map<string, Dialect>();
  for (const [i, raw] of entries.entries()) {
    const e = raw as Partial<DatabaseEntry>;
    const argv = Array.isArray(e.arguments) ? e.arguments : typeof e.command === "string" ? shellWords(e.command) : undefined;
    if (typeof e.directory !== "string" || typeof e.file !== "string" || argv === undefined || argv.length === 0) {
      return { unavailable: `the compile database ${place} is partial: entry ${i + 1} has no directory, file and command` };
    }
    const abs = path.resolve(e.directory, e.file);
    if (!existsSync(abs)) return { unavailable: `the compile database ${place} is partial: entry ${i + 1} names ${e.file}, which is not on disk` };
    const real = realpathSync(abs);
    const rel = path.relative(root, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const key = rel.split(path.sep).join("/");
    if (!files.has(key)) files.set(key, dialectOf(argv, real));
  }
  return { folder: path.dirname(file), files };
}

/** The program type-based resolution for C and C++ runs, as the find order names it. */
export const CLANGD = "clangd";

/**
 * The lowest clangd code-graph supports: the first whose `textDocument/symbolInfo` gives a symbol's
 * declaration and definition ranges, which answerOf reads (LLVM 16, clangd's Protocol.cpp). Its
 * flags (CLANGD_FLAGS) are all in clangd 9.
 */
export const LOWEST_CLANGD = "16";

/**
 * The clangd code-graph installs when a machine has none it supports: a release of clangd's own, from its
 * release page, at or above LOWEST_CLANGD. Each asset is a zip of one folder, `clangd_<version>/`,
 * which holds `bin/clangd` and, in `lib/clang/<major>/`, clang's resource headers, which clangd
 * finds beside itself; the folder becomes code-graph's copy as it is. The macOS asset serves Apple silicon
 * and Intel alike. clangd publishes no build for Linux on arm64 or for Windows on arm64. The project
 * publishes no checksum file; each sha256 is of the asset as its release page serves it.
 */
export const CLANGD_RELEASE = "23.1.0";
const RELEASE_PAGE = "https://github.com/clangd/clangd/releases";
const asset = (system: string): string => `${RELEASE_PAGE}/download/${CLANGD_RELEASE}/clangd-${system}-${CLANGD_RELEASE}.zip`;
const FOLDER = { format: "zip", from: `clangd_${CLANGD_RELEASE}/`, to: "" } as const;
const MAC = { url: asset("mac"), sha256: "1082e6638223b785ca2daf0939f13afcd0bb95c84ee9a4bbaff4745365159253", archive: FOLDER };
export const CLANGD_PIN: ToolRelease = {
  version: CLANGD_RELEASE,
  page: RELEASE_PAGE,
  assets: {
    "darwin-arm64": MAC,
    "darwin-x64": MAC,
    "linux-x64": { url: asset("linux"), sha256: "e53b1a96196095faedb7642cf64964f7fb9ad4a0c1f00dd2c172a3d9dcbafdfd", archive: FOLDER },
    "win32-x64": { url: asset("windows"), sha256: "23412a240756a162e7b98a282f36aa2a23a88db5ce16a0cbc4fef7253768c810", archive: FOLDER },
  },
};

/** `clangd --version`'s first line: `[<vendor> ]clangd version <version>[ …]`. */
const VERSION_LINE = /\bclangd version (\d+(?:\.\d+)*)/;

/** Whether a report is at or above the lowest clangd code-graph supports. */
export function supportedClangd(report: string): boolean {
  const match = VERSION_LINE.exec(report);
  return match !== null && atLeast(versionNumbers(match[1]!), versionNumbers(LOWEST_CLANGD));
}

/** The compile database clangd would read in the repo, as its place and the hash of its text, or "none". */
function databaseState(repoDir: string): string {
  const place = DATABASE_PLACES.find((p) => existsSync(path.join(repoDir, p)));
  if (place === undefined) return "none";
  try {
    return `${place} sha256:${createHash("sha256").update(readFileSync(path.join(repoDir, place))).digest("hex")}`;
  } catch {
    return `${place} unreadable`;
  }
}

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type Location = { uri: string; range: Range };
type Diagnostic = { range: Range; severity?: number };
/** clangd's `textDocument/symbolInfo` answer for one symbol. */
export type SymbolDetails = { name: string; containerName?: string; usr?: string; declarationRange?: Location; definitionRange?: Location };

/** A language server's connection over its standard input and output (the LSP base protocol). */
class Connection {
  private buffer = Buffer.alloc(0);
  private next = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private diagnostics = new Map<string, Diagnostic[]>();
  private waiting = new Map<string, () => void>();
  private failed: Error | null = null;
  private readonly child;

  constructor(program: string, folder: string, cwd: string) {
    this.child = spawn(program, [`--compile-commands-dir=${folder}`, ...CLANGD_FLAGS], { cwd, stdio: ["pipe", "pipe", "ignore"] });
    this.child.stdout.on("data", (data: Buffer) => this.read(data));
    const fail = (error: Error) => {
      this.failed = error;
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
      for (const w of this.waiting.values()) w();
    };
    this.child.on("error", fail);
    this.child.on("exit", (code, signal) => fail(new Error(`clangd stopped (${signal ?? code})`)));
  }

  private read(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const head = this.buffer.indexOf("\r\n\r\n");
      if (head < 0) return;
      const length = Number(/Content-Length: *(\d+)/i.exec(this.buffer.subarray(0, head).toString("ascii"))?.[1] ?? NaN);
      if (Number.isNaN(length) || this.buffer.length < head + 4 + length) return;
      const message = JSON.parse(this.buffer.subarray(head + 4, head + 4 + length).toString("utf8")) as {
        id?: number;
        method?: string;
        params?: { uri: string; diagnostics: Diagnostic[] };
        result?: unknown;
        error?: { message: string };
      };
      this.buffer = this.buffer.subarray(head + 4 + length);
      if (message.method === undefined && message.id !== undefined) {
        const p = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) p?.reject(new Error(message.error.message));
        else p?.resolve(message.result ?? null);
      } else if (message.method === "textDocument/publishDiagnostics" && message.params) {
        this.diagnostics.set(message.params.uri, message.params.diagnostics);
        this.waiting.get(message.params.uri)?.();
      } else if (message.method !== undefined && message.id !== undefined) {
        // A request from clangd, such as one for its work-done progress: answered with nothing.
        this.send({ id: message.id, result: null });
      }
    }
  }

  private send(message: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    this.child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  request<T>(method: string, params: object): Promise<T> {
    if (this.failed) return Promise.reject(this.failed);
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: object): void {
    this.send({ method, params });
  }

  /** Opens a file with its text, and waits for clangd's diagnostics for it, which come once its syntax tree is built. */
  async open(uri: string, languageId: string, text: string): Promise<Diagnostic[]> {
    this.diagnostics.delete(uri);
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`clangd gave no answer for ${fileURLToPath(uri)} in ${FILE_TIMEOUT_MS / 1000}s`)), FILE_TIMEOUT_MS);
      this.waiting.set(uri, () => {
        clearTimeout(timer);
        this.waiting.delete(uri);
        if (this.failed) reject(this.failed);
        else resolve();
      });
    });
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
    await done;
    return this.diagnostics.get(uri) ?? [];
  }

  async close(): Promise<void> {
    if (!this.failed) {
      try {
        await this.request("shutdown", {});
        this.notify("exit", {});
      } catch {
        // Stopped already.
      }
    }
    this.child.kill();
  }
}

/** A UTF-16 offset in a text as an LSP position: its line and its UTF-16 column, both from 0. */
export function positionAt(text: string, offset: number): Position {
  let line = 0;
  let start = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) {
    line++;
    start = i + 1;
  }
  return { line, character: offset - start };
}

/** Whether an error clangd reports is at the call: its range holds the call's name, or starts on its line. */
function errorAt(errors: readonly Diagnostic[], at: Position): boolean {
  const before = (a: Position, b: Position) => a.line < b.line || (a.line === b.line && a.character <= b.character);
  return errors.some((d) => d.range.start.line === at.line || (before(d.range.start, at) && before(at, d.range.end)));
}

type Place = { index: number; name: string; start: number; end: number };

/** The repo's path of a URI clangd gives, or null outside the repo. */
function repoPath(root: string, uri: string): string | null {
  let file = fileURLToPath(uri);
  try {
    file = realpathSync(file);
  } catch {
    // A file that is gone: its path as given.
  }
  const rel = path.relative(root, file);
  return rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(path.sep).join("/");
}

/** The last part of a qualified C++ name, `a::b::` or `a::b`, or "" for none. */
const lastPart = (container: string | undefined): string => (container ?? "").replace(/::$/, "").split("::").at(-1) ?? "";

/** The one symbol clangd gives at a call, when it is of the call's name; else null. */
function symbolNamed(symbols: readonly SymbolDetails[] | null, name: string): SymbolDetails | null {
  // A using-declaration names the declarations it brings in (C++ [namespace.udecl]): clangd gives
  // both, and the call goes to what it names. clang's USR marks one with `@UD@`.
  const named = (symbols ?? []).filter((s) => !s.usr?.includes("@UD@"));
  return named.length === 1 && named[0]!.name === name ? named[0]! : null;
}

/**
 * The answer for one call from clangd's symbol at its position (see the head of the file): `nodes`
 * are the graph's nodes by file.
 */
export function answerOf(
  root: string,
  nodes: ReadonlyMap<string, Place[]>,
  name: string,
  symbols: readonly SymbolDetails[] | null,
  definitions: readonly Location[] | null,
  external?: Set<string>,
): ToolAnswer {
  const s = symbolNamed(symbols, name);
  if (s === null) return UNRESOLVED;
  const constructor = lastPart(s.containerName) === s.name;
  const definition = definitions?.length === 1 ? definitions[0] : s.definitionRange;
  const where = constructor ? s.declarationRange : (definition ?? s.declarationRange);
  if (where === undefined) return UNRESOLVED;
  const file = repoPath(root, where.uri);
  if (file === null) {
    // Declared outside the repo: external, unless the repo defines it.
    const def = definition === undefined ? null : repoPath(root, definition.uri);
    if (def !== null) return UNRESOLVED;
    external?.add(fileURLToPath(where.uri));
    return EXTERNAL;
  }
  const node = nodeAt(nodes, file, s.name, where.range.start.line + 1, constructor);
  return node === null ? UNRESOLVED : { nodes: [node] };
}

/**
 * The node of the graph that fits a symbol by place: of its name, in its file, over its line (from
 * 1), the innermost one, or the outermost for a constructor's class. Null when none or two fit.
 */
function nodeAt(nodes: ReadonlyMap<string, Place[]>, file: string, name: string, line: number, outermost = false): number | null {
  const fit = (nodes.get(file) ?? []).filter((n) => n.name === name && n.start <= line && n.end >= line);
  if (fit.length === 0) return null;
  const sizes = fit.map((n) => n.end - n.start);
  const pick = outermost ? Math.max(...sizes) : Math.min(...sizes);
  const chosen = fit.filter((n) => n.end - n.start === pick);
  return chosen.length === 1 ? chosen[0]!.index : null;
}

/** The may edge rule of C++'s virtual dispatch (CODE_GRAPH.md, "The first may edges are dispatch to an override"). */
export const OVERRIDE_RULE = "override";

/** LSP's symbol kind clangd gives a constructor and a destructor alike (SymbolKind.Constructor). */
const CONSTRUCTOR_KIND = 9;
/** LSP's symbol kinds of a function a call can be written in: a method, a constructor or a destructor, a free function. */
const FUNCTION_KINDS: ReadonlySet<number> = new Set([6, CONSTRUCTOR_KIND, 12]);

/**
 * Whether clang's USR names a member function: a function (`@F@`) declared in a class, a structure
 * or a union (`@S`, a class template's `@ST`, a partial specialization's `@SP`, `@U`). Only a member
 * function can be virtual (C++ [class.virtual]), so no other is asked for its overriders.
 */
export function memberFunctionUsr(usr: string | undefined): boolean {
  const at = usr?.lastIndexOf("@F@") ?? -1;
  return at > 0 && /@(?:S|ST|SP|U)[@>]/.test(usr!.slice(0, at));
}

/**
 * How a call names the object its member function is called on, read off the text before the
 * name (C++ [expr.ref], [class.mfct.non.static]):
 * - qualified: `Base::m()`, `p->Base::m()`, `this->Base::m()`, which call the function the name
 *   writes, by no dispatch ([class.virtual] p16);
 * - implicit: `m()`, which in a member function is `(*this).m()`;
 * - this: `this->m()`;
 * - value: `p->m()`, `r.m()`, `f().m()`; `at` is the offset of the receiver's last character.
 */
export type Receiver = { kind: "qualified" } | { kind: "implicit" } | { kind: "this" | "value"; at: number };

/** The receiver of the call whose name starts at `pos` in `text`. */
export function receiverOf(text: string, pos: number): Receiver {
  let i = pos - 1;
  const skipSpace = (): void => {
    while (i >= 0 && /\s/.test(text[i]!)) i--;
  };
  const wordEndsAt = (word: string): boolean => text.slice(i - word.length + 1, i + 1) === word && !/\w/.test(text[i - word.length] ?? "");
  skipSpace();
  // `p->template m<T>()` names the member after the keyword ([temp.names]).
  if (wordEndsAt("template")) {
    i -= "template".length;
    skipSpace();
  }
  if (text[i] === ":" && text[i - 1] === ":") return { kind: "qualified" };
  if (text[i] === ".") i -= 1;
  else if (text[i] === ">" && text[i - 1] === "-") i -= 2;
  else return { kind: "implicit" };
  skipSpace();
  return { kind: wordEndsAt("this") ? "this" : "value", at: i };
}

const before = (a: Position, b: Position) => a.line < b.line || (a.line === b.line && a.character <= b.character);
const holds = (s: DocumentSymbol, at: Position): boolean => s.range !== undefined && before(s.range.start, at) && before(at, s.range.end);

/** Whether a position is inside a constructor or a destructor of a file's outline (clangd's document symbols). */
function inConstructor(outline: readonly DocumentSymbol[] | null, at: Position): boolean {
  return (outline ?? []).some((s) => holds(s, at) && (s.kind === CONSTRUCTOR_KIND || inConstructor(s.children ?? null, at)));
}

/**
 * The place of the name of the innermost function of a file's outline around a position, where
 * clangd's type hierarchy names the function's class; null outside any function, or when clangd
 * gives the function no name's place.
 */
function enclosingFunctionName(outline: readonly DocumentSymbol[] | null, at: Position): Position | null {
  let found: Position | null = null;
  const walk = (symbols: readonly DocumentSymbol[]): void => {
    for (const s of symbols) {
      if (!holds(s, at)) continue;
      if (FUNCTION_KINDS.has(s.kind)) found = (s as DocumentSymbol & { selectionRange?: { start: Position } }).selectionRange?.start ?? null;
      walk(s.children ?? []);
    }
  };
  walk(outline ?? []);
  return found;
}

type At = { textDocument: { uri: string }; position: Position };
const atStart = (loc: Location): At => ({ textDocument: { uri: loc.uri }, position: loc.range.start });
const placeKey = (loc: Location): string => `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}`;
/** clangd's data of a type hierarchy item: the class's symbol id and its parents', each with its own. */
type ClassData = { symbolID?: string; parents?: readonly ClassData[] };
/** A class as clangd's type hierarchy gives it; clangd takes the item back to answer its subtypes. */
type ClassItem = { data?: ClassData };

/**
 * clangd's answers about virtual dispatch, each asked once: the overriders of a declaration
 * (`textDocument/implementation`), the class of a method with the classes above it and the class a
 * receiver's type names (its type hierarchy). A question clangd refuses, as one about a file it has
 * not opened, has no answer.
 */
class Dispatch {
  private readonly overriders = new Map<string, Promise<Location[]>>();
  private readonly direct = new Map<string, Promise<Location[]>>();
  private readonly lines = new Map<string, Promise<ReadonlySet<string> | null>>();
  private readonly classes = new Map<string, Promise<ClassItem | null>>();
  private readonly subclasses = new Map<string, Promise<ReadonlySet<string>>>();

  constructor(private readonly conn: Connection) {}

  private static once<T>(cache: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> {
    let answer = cache.get(key);
    if (answer === undefined) cache.set(key, (answer = ask()));
    return answer;
  }

  private implementations(key: string, where: At): Promise<Location[]> {
    return Dispatch.once(this.direct, key, async () => (await this.conn.request<Location[] | null>("textDocument/implementation", where).catch(() => null)) ?? []);
  }

  /**
   * Every method that overrides the declaration `usr` names, at any depth. clangd's implementation
   * answers only the direct overriders, so each of them is asked in turn. `where` is a place that
   * names the declaration, as the call's name does.
   */
  overridersOf(usr: string, where: At): Promise<Location[]> {
    return Dispatch.once(this.overriders, usr, async () => {
      const found: Location[] = [];
      const seen = new Set<string>();
      let level = await this.implementations(usr, where);
      while (level.length > 0) {
        const fresh = level.filter((loc) => !seen.has(placeKey(loc)));
        for (const loc of fresh) seen.add(placeKey(loc));
        found.push(...fresh);
        level = (await Promise.all(fresh.map((loc) => this.implementations(placeKey(loc), atStart(loc))))).flat();
      }
      return found;
    });
  }

  /** The class a method at `loc` is a member of, with every class above it, by clangd's symbol ids; null when clangd gives none. */
  lineOf(loc: Location): Promise<ReadonlySet<string> | null> {
    return Dispatch.once(this.lines, placeKey(loc), async () => {
      const items = await this.conn.request<{ data?: ClassData }[] | null>("textDocument/prepareTypeHierarchy", atStart(loc)).catch(() => null);
      if (items?.length !== 1 || items[0]!.data?.symbolID === undefined) return null;
      const ids = new Set<string>();
      const walk = (d: ClassData): void => {
        if (d.symbolID !== undefined) ids.add(d.symbolID);
        for (const p of d.parents ?? []) walk(p);
      };
      walk(items[0]!.data);
      return ids;
    });
  }

  /** The class of the receiver whose last character is at `where`, the class its static type names (unwrapping a pointer or a reference); null when clangd gives none. */
  async classAt(where: At): Promise<ClassItem | null> {
    const types = await this.conn.request<Location[] | null>("textDocument/typeDefinition", where).catch(() => null);
    if (types?.length !== 1) return null;
    return this.classNamedAt(atStart(types[0]!));
  }

  /**
   * The class clangd's type hierarchy gives at `where`: the class a class's name names, or the class
   * of the method a method's name names; null when clangd gives none, as at a free function.
   */
  classNamedAt(where: At): Promise<ClassItem | null> {
    return Dispatch.once(this.classes, `${where.textDocument.uri}:${where.position.line}:${where.position.character}`, async () => {
      const items = await this.conn.request<ClassItem[] | null>("textDocument/prepareTypeHierarchy", where).catch(() => null);
      return items?.length === 1 && items[0]!.data?.symbolID !== undefined ? items[0]! : null;
    });
  }

  /**
   * The symbol ids of the classes below `item`, at any depth, by clangd's subtypes. A class derived
   * from an instance of a class template, as `class K : public T<int>`, lists the instance among the
   * classes above it, by an id of the instance's own, yet clangd's subtypes of the template name K.
   */
  below(item: ClassItem): Promise<ReadonlySet<string>> {
    return Dispatch.once(this.subclasses, item.data!.symbolID!, async () => {
      const ids = new Set<string>();
      let level: ClassItem[] = [item];
      while (level.length > 0) {
        const next = await Promise.all(level.map((i) => this.conn.request<ClassItem[] | null>("typeHierarchy/subtypes", { item: i }).catch(() => null)));
        level = next.flat().filter((i): i is ClassItem => i !== null && i.data?.symbolID !== undefined && !ids.has(i.data.symbolID));
        for (const i of level) ids.add(i.data!.symbolID!);
      }
      return ids;
    });
  }

  /**
   * Whether the method at `loc` is a member of `receiver` or of a class below it: by the classes
   * above the method's own, or, when they do not name the receiver, as when the receiver is a class
   * template and the method's class derives from an instance of it, by the receiver's subtypes.
   */
  async isAtOrBelow(loc: Location, receiver: ClassItem): Promise<boolean> {
    const line = await this.lineOf(loc);
    if (line === null) return false;
    if (line.has(receiver.data!.symbolID!)) return true;
    const below = await this.below(receiver);
    return [...line].some((id) => below.has(id));
  }
}

/**
 * The may edges of a call by virtual dispatch (CODE_GRAPH.md, "The first may edges are dispatch to
 * an override"; Class Hierarchy Analysis): a call of a member function through an object, a pointer
 * or a reference, or by its bare name in a member, may run each method of the repo that overrides
 * the function it names, at any depth, in a class below the receiver's static class. On its own
 * object, the receiver's static class is the class of the member function the call is written in,
 * when clangd gives none at the receiver; with no receiver's class known, below the function's own
 * class. Below a class template is any class derived from an instance of it. None for a call qualified by a class, nor
 * for one on its own object, `m()` or `this->m()`, inside a constructor or a destructor, which bind
 * statically (C++ [class.virtual] p16, [class.cdtor] p4). A non-virtual or `final` function has no
 * overriders. Each overrider is a node by place as the must edge's target is; the must edge's node
 * is never also a may edge.
 */
async function overridesOf(
  dispatch: Dispatch,
  root: string,
  nodes: ReadonlyMap<string, Place[]>,
  answer: ToolAnswer,
  symbol: SymbolDetails,
  text: string,
  call: ToolCall,
  uri: string,
  outline: readonly DocumentSymbol[] | null,
): Promise<number[]> {
  const external = "state" in answer && answer.state === "external";
  if (call.inMacro || !memberFunctionUsr(symbol.usr) || !("nodes" in answer || external)) return [];
  const receiver = receiverOf(text, call.pos);
  if (receiver.kind === "qualified") return [];
  if (receiver.kind !== "value" && inConstructor(outline, positionAt(text, call.pos))) return [];
  const overriders = await dispatch.overridersOf(symbol.usr!, { textDocument: { uri }, position: positionAt(text, call.pos) });
  if (overriders.length === 0) return [];
  // On its own object, `m()`, `this->m()` or `(*this).m()`, the receiver's static class is the class
  // of the member function the call is written in, when clangd does not give it at the receiver.
  let below = receiver.kind === "implicit" ? null : await dispatch.classAt({ textDocument: { uri }, position: positionAt(text, receiver.at) });
  const onSelf = receiver.kind !== "value" || /\(\s*\*\s*this\s*\)$/.test(text.slice(0, receiver.at + 1));
  if (below === null && onSelf) {
    const name = enclosingFunctionName(outline, positionAt(text, call.pos));
    if (name !== null) below = await dispatch.classNamedAt({ textDocument: { uri }, position: name });
  }
  const must = "nodes" in answer ? answer.nodes[0] : -1;
  const found = new Set<number>();
  for (const loc of overriders) {
    if (below !== null && !(await dispatch.isAtOrBelow(loc, below))) continue;
    const file = repoPath(root, loc.uri);
    const node = file === null ? null : nodeAt(nodes, file, symbol.name, loc.range.start.line + 1);
    if (node !== null && node !== must) found.add(node);
  }
  return [...found].sort((a, b) => a - b);
}

/** The files to ask, in order: the database's own, then the headers they include, as clangd resolves each `#include`. */
async function filesToAsk(conn: Connection, root: string, database: Database, input: ToolInput, opened: Map<string, Diagnostic[]>): Promise<string[]> {
  const order: string[] = [];
  const queue = [...database.files.keys()].filter((f) => input.files.has(f)).sort();
  const seen = new Set(queue);
  while (queue.length > 0) {
    const file = queue.shift()!;
    const uri = pathToFileURL(path.join(root, file)).href;
    const dialect = database.files.get(file);
    opened.set(file, (await conn.open(uri, dialect === "cpp" ? "cpp" : "c", input.files.get(file)!)).filter((d) => d.severity === 1));
    order.push(file);
    const links = (await conn.request<{ target?: string }[] | null>("textDocument/documentLink", { textDocument: { uri } })) ?? [];
    for (const link of links) {
      if (link.target === undefined) continue;
      const included = repoPath(root, link.target);
      if (included === null || seen.has(included) || !input.files.has(included)) continue;
      seen.add(included);
      queue.push(included);
    }
  }
  return order;
}

/** The note of a run whose clangd tags no document symbol, so no function a macro defines is a node. */
export const UNTAGGED_NOTE = "its document symbols carry no tags, which tell a definition from a declaration, so no function a macro's expansion defines is a node";

/**
 * Asks clangd about every call of the files it can read by the database; the rest are unresolved.
 * `made` gets the functions their macros' expansions define (macro-functions.ts).
 */
export async function answerCalls(
  repoDir: string,
  database: Database,
  input: ToolInput,
  note: (text: string) => void,
  readFrom: (places: readonly string[]) => void = () => {},
  program: string = CLANGD,
  made: (nodes: readonly MadeNode[]) => void = () => {},
): Promise<ToolAnswer[]> {
  const root = realpathSync(repoDir);
  const nodes = new Map<string, Place[]>();
  const parserNodes = new Map<string, ParserNode[]>();
  input.nodes.forEach((node, index) => {
    parserNodes.set(node.path, [...(parserNodes.get(node.path) ?? []), { index, name: node.name, start: node.start, end: node.end }]);
    const here = nodes.get(node.path) ?? [];
    here.push({ index, name: node.name, start: node.start, end: node.end });
    nodes.set(node.path, here);
  });
  const answers: ToolAnswer[] = input.calls.map(() => UNRESOLVED);
  const external = new Set<string>();
  const conn = new Connection(program, database.folder, root);
  try {
    await conn.request("initialize", { processId: process.pid, rootUri: pathToFileURL(root).href, capabilities: { textDocument: { publishDiagnostics: {}, documentSymbol: { hierarchicalDocumentSymbolSupport: true } } } });
    conn.notify("initialized", {});
    const errors = new Map<string, Diagnostic[]>();
    // Every file is opened before any is asked, so a definition in one is known to a call in another.
    const asked = await filesToAsk(conn, root, database, input, errors);
    const dispatch = new Dispatch(conn);
    const callsOf = new Map<string, number[]>();
    input.calls.forEach((call, i) => callsOf.set(call.path, [...(callsOf.get(call.path) ?? []), i]));
    let untagged = false;
    for (const file of asked) {
      const uri = pathToFileURL(path.join(root, file)).href;
      const outline = await conn.request<DocumentSymbol[] | null>("textDocument/documentSymbol", { textDocument: { uri } });
      const macroMade = macroFunctions(file, outline, parserNodes.get(file) ?? []);
      untagged ||= macroMade.untagged;
      if (macroMade.made.length > 0) made(macroMade.made);
      const text = input.files.get(file)!;
      const fileErrors = errors.get(file) ?? [];
      await Promise.all(
        (callsOf.get(file) ?? []).map(async (i) => {
          const call = input.calls[i]!;
          const at = positionAt(text, call.pos);
          if (errorAt(fileErrors, at)) return;
          const where = { textDocument: { uri }, position: at };
          const [symbols, definitions] = await Promise.all([
            conn.request<SymbolDetails[] | null>("textDocument/symbolInfo", where),
            conn.request<Location[] | null>("textDocument/definition", where),
          ]);
          const answer = answerOf(root, nodes, call.name, symbols, definitions, external);
          const symbol = symbolNamed(symbols, call.name);
          const may = symbol === null ? [] : await overridesOf(dispatch, root, nodes, answer, symbol, text, call, uri, outline);
          answers[i] = may.length === 0 ? answer : { ...answer, may: [{ rule: OVERRIDE_RULE, nodes: may as [number, ...number[]] }] };
        }),
      );
    }
    if (untagged) note(UNTAGGED_NOTE);
    const unasked = new Set(input.calls.map((c) => c.path).filter((f) => !asked.includes(f)));
    if (unasked.size > 0) note(`${unasked.size} file${unasked.size === 1 ? "" : "s"} the compile database neither compiles nor includes, whose calls are unresolved`);
  } finally {
    await conn.close();
  }
  readFrom([...external].sort());
  return answers;
}

/** clangd, the type-based tool for C and C++. */
export const clangdTool: LanguageTool = {
  name: "clangd",
  copy: {
    program: CLANGD,
    what: "clangd",
    versionArgs: ["--version"],
    report: ({ stdout }) => stdout.trim().split("\n")[0]!.trim(),
    lowest: `clangd ${LOWEST_CLANGD}`,
    supported: supportedClangd,
    programInstalls: true,
    release: CLANGD_PIN,
  },
  open(repoDir: string, found): OpenedTool {
    const database = findDatabase(repoDir);
    if ("unavailable" in database) return database;
    return { answer: (input, note, readFrom, made) => answerCalls(repoDir, database, input, note, readFrom, found.path ?? CLANGD, made) };
  },
  // What it reads beyond the commit is the project's compile database, which a build makes and git
  // does not hold, and the headers outside the repo that its answers name (the places): whether
  // each is still on disk.
  builtWith(repoDir: string, places: readonly string[]): BuiltWith {
    const held = places.map((place) => `${place}: ${existsSync(place) ? "held" : "not held"}`);
    return { packages: [`compile database: ${databaseState(repoDir)}`, ...held].join("\n") };
  },
};
