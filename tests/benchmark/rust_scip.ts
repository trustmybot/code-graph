// A reader for SCIP index files, the open format rust-analyzer's `scip` command writes
// (https://github.com/sourcegraph/scip, scip.proto). It decodes only what type-based resolution for Rust reads:
// each document's path, position encoding and occurrences, and each symbol's kind. Protobuf's
// wire format (https://protobuf.dev/programming-guides/encoding/) is read by hand, so code-graph carries
// no package for it. It was languages/rust/scip.ts before the TypeScript build was deleted (docs/RUST_MIGRATION.md,
// step 4); rust/tools/src/rust/scip.rs reads the same for type-based resolution. The Rust benchmark's judge reads it
// (rust_analyzer.ts).

/** One occurrence of a symbol in a document. Lines and characters are 0-based, as SCIP writes them. */
export type Occurrence = { line: number; start: number; endLine: number; end: number; symbol: string; roles: number };

/** A document of the index: its path from the project's root, its position encoding, and what it holds. */
export type ScipDocument = { path: string; encoding: number; occurrences: Occurrence[]; kinds: Map<string, number> };

/** SymbolRole.Definition in scip.proto: the occurrence defines the symbol. */
export const ROLE_DEFINITION = 1;

/** PositionEncoding in scip.proto: a character is a UTF-8 byte, or a UTF-16 code unit. */
export const ENCODING = { utf8: 1, utf16: 2 } as const;

/** SymbolInformation.Kind in scip.proto: an enum's variant. */
export const KIND_ENUM_MEMBER = 12;

/** SymbolInformation.Kind in scip.proto that holds a value, as rust-analyzer gives them: Constant, Field and StaticVariable. */
export const VALUE_KINDS: ReadonlySet<number> = new Set([8, 15, 82]);

// Field numbers in scip.proto.
const INDEX_DOCUMENTS = 2;
const DOCUMENT = { relativePath: 1, occurrences: 2, symbols: 3, positionEncoding: 6 } as const;
const OCCURRENCE = { range: 1, symbol: 2, roles: 3 } as const;
const SYMBOL_INFORMATION = { symbol: 1, kind: 5 } as const;

// Protobuf's wire types.
const WIRE = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 } as const;

type Field = { no: number; varint: number; bytes: Uint8Array | null };

const utf8 = new TextDecoder();

/** Reads a varint at `at`; returns it and the offset after it. */
function varint(buf: Uint8Array, at: number): [number, number] {
  let out = 0;
  let scale = 1;
  for (let i = at; i < buf.length; i++) {
    const b = buf[i]!;
    out += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) return [out, i + 1];
    scale *= 128;
  }
  throw new Error("scip: a varint runs past the end");
}

function* fields(buf: Uint8Array): Generator<Field> {
  let i = 0;
  while (i < buf.length) {
    const [key, next] = varint(buf, i);
    i = next;
    const no = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === WIRE.varint) {
      const [value, after] = varint(buf, i);
      i = after;
      yield { no, varint: value, bytes: null };
    } else if (wire === WIRE.bytes) {
      const [length, after] = varint(buf, i);
      if (after + length > buf.length) throw new Error("scip: a field runs past the end");
      yield { no, varint: 0, bytes: buf.subarray(after, after + length) };
      i = after + length;
    } else if (wire === WIRE.fixed64) i += 8;
    else if (wire === WIRE.fixed32) i += 4;
    else throw new Error(`scip: unknown wire type ${wire}`);
  }
}

/** A repeated varint field, packed or not. */
function varints(f: Field, into: number[]): void {
  if (f.bytes === null) {
    into.push(f.varint);
    return;
  }
  for (let i = 0; i < f.bytes.length; ) {
    const [value, next] = varint(f.bytes, i);
    into.push(value);
    i = next;
  }
}

function occurrence(buf: Uint8Array): Occurrence | null {
  const range: number[] = [];
  let symbol = "";
  let roles = 0;
  for (const f of fields(buf)) {
    if (f.no === OCCURRENCE.range) varints(f, range);
    else if (f.no === OCCURRENCE.symbol && f.bytes !== null) symbol = utf8.decode(f.bytes);
    else if (f.no === OCCURRENCE.roles) roles = f.varint;
  }
  // A range is [line, start, end] on one line, or [line, start, endLine, end].
  if (range.length === 3) return { line: range[0]!, start: range[1]!, endLine: range[0]!, end: range[2]!, symbol, roles };
  if (range.length === 4) return { line: range[0]!, start: range[1]!, endLine: range[2]!, end: range[3]!, symbol, roles };
  return null;
}

function document(buf: Uint8Array): ScipDocument {
  const doc: ScipDocument = { path: "", encoding: 0, occurrences: [], kinds: new Map() };
  for (const f of fields(buf)) {
    if (f.no === DOCUMENT.relativePath && f.bytes !== null) doc.path = utf8.decode(f.bytes);
    else if (f.no === DOCUMENT.positionEncoding) doc.encoding = f.varint;
    else if (f.no === DOCUMENT.occurrences && f.bytes !== null) {
      const o = occurrence(f.bytes);
      if (o !== null) doc.occurrences.push(o);
    } else if (f.no === DOCUMENT.symbols && f.bytes !== null) {
      let symbol = "";
      let kind = 0;
      for (const g of fields(f.bytes)) {
        if (g.no === SYMBOL_INFORMATION.symbol && g.bytes !== null) symbol = utf8.decode(g.bytes);
        else if (g.no === SYMBOL_INFORMATION.kind) kind = g.varint;
      }
      if (symbol !== "") doc.kinds.set(symbol, kind);
    }
  }
  return doc;
}

/** The documents of a whole SCIP index. */
export function readScip(bytes: Uint8Array): ScipDocument[] {
  const out: ScipDocument[] = [];
  for (const f of fields(bytes)) if (f.no === INDEX_DOCUMENTS && f.bytes !== null) out.push(document(f.bytes));
  return out;
}

/** Whether a symbol is local to a document: a variable, a parameter or a closure (scip.proto, "local"). */
export const isLocal = (symbol: string): boolean => symbol.startsWith("local ");

/**
 * A SCIP method descriptor, `<name>(<disambiguator>).`, the descriptor of a function or a method
 * (SCIP's symbol grammar, "method"): a symbol that ends with it names one.
 */
export const METHOD_DESCRIPTOR_END = ").";

/** Whether a symbol names a function or a method: its last descriptor is a method descriptor. */
export const isFunction = (symbol: string): boolean => !isLocal(symbol) && symbol.endsWith(METHOD_DESCRIPTOR_END);

/**
 * The package a global symbol belongs to, `<manager> <name> <version>`: a symbol is
 * `<scheme> <manager> <name> <version> <descriptors>`, its first four parts each ending at a space.
 */
export function packageOf(symbol: string): string {
  const parts = symbol.split(" ", 4);
  return parts.length === 4 ? `${parts[1]} ${parts[2]} ${parts[3]}` : "";
}

/** A global symbol's descriptors, after its package: `<scheme> <manager> <name> <version> <descriptors>`; "" for a local. */
function descriptorsOf(symbol: string): string {
  const parts = symbol.split(" ");
  return parts.length < 5 || isLocal(symbol) ? "" : parts.slice(4).join(" ");
}

/** A plain descriptor name (SCIP's symbol grammar, "simple-identifier"). */
const SIMPLE_NAME = String.raw`[\w+\-$]+`;

/**
 * Whether a symbol names a free function: namespaces, then a method descriptor `name().` with no type
 * or implementation it is in, as rust-analyzer writes a function item of a module (`shelf/stack().`).
 */
export const isFreeFunction = (symbol: string): boolean => new RegExp(String.raw`^(?:${SIMPLE_NAME}/)*${SIMPLE_NAME}\(\)\.$`).test(descriptorsOf(symbol));

/** A name in an implementation's brackets: plain, or in backticks with its generic arguments (`` `Bag<T>` ``). */
const IMPL_PART = String.raw`\[(${SIMPLE_NAME}|\x60[^\x60]+\x60)\]`;

/**
 * The type and the trait of a method of an implementation of a trait, as rust-analyzer writes one
 * (`a/impl#[Tables][Default]default().`): the symbol of the type it is for, in the same namespaces
 * (`a/Tables#`), and the trait's own name, generic arguments dropped. Null for any other symbol.
 */
export function traitImplMethod(symbol: string): { type: string; trait: string } | null {
  const descriptors = descriptorsOf(symbol);
  const match = new RegExp(String.raw`^((?:${SIMPLE_NAME}/)*)impl#${IMPL_PART}${IMPL_PART}${SIMPLE_NAME}\(\)\.$`).exec(descriptors);
  if (match === null) return null;
  const bare = (part: string): string => part.replace(/^`|`$/g, "").replace(/<.*$/, "");
  const type = bare(match[2]!);
  if (!new RegExp(`^${SIMPLE_NAME}$`).test(type)) return null;
  return { type: `${symbol.slice(0, symbol.length - descriptors.length)}${match[1]}${type}#`, trait: bare(match[3]!) };
}

/**
 * The method descriptor, `name().`, of a method an implementation of a trait defines, as rust-analyzer
 * writes one (`a/impl#[Circle][Shape]area().` gives `area().`), whatever type it is for: a blanket
 * implementation's `[T]` and a reference's backticked type included. Its trait's method is the trait's
 * symbol then the same descriptor (`a/Shape#area().`). Null for any other symbol.
 *
 * The brackets hold the trait's name alone, not its symbol: rust-analyzer writes no relationship
 * (SymbolInformation.relationships, `is_implementation`) from the method to the trait's, so which
 * trait it is is read from the implementation's header (tool.ts).
 */
export function traitImplMethodDescriptor(symbol: string): string | null {
  const match = new RegExp(String.raw`^(?:${SIMPLE_NAME}/)*impl#${IMPL_PART}${IMPL_PART}(${SIMPLE_NAME}\([^)]*\)\.)$`).exec(descriptorsOf(symbol));
  return match === null ? null : match[3]!;
}

/** The crates of Rust's standard library, whose derive macros are built in (The Rust Reference, "Derive"). */
const STANDARD_CRATES: ReadonlySet<string> = new Set(["core", "alloc", "std"]);

/** Whether a symbol is the built-in derive macro of the named trait: in a crate of the standard library, its last descriptor `<trait>:`. */
export function isBuiltinDerive(symbol: string, trait: string): boolean {
  const name = symbol.split(" ", 4)[2];
  return name !== undefined && STANDARD_CRATES.has(name) && (descriptorsOf(symbol) === `${trait}:` || descriptorsOf(symbol).endsWith(`/${trait}:`));
}

/**
 * The symbol a type descriptor is in:`… E#V#` is in `… E#`. Null when the symbol does not end in a
 * type descriptor (`name#`, the name plain or in backticks).
 */
export function ownerOfType(symbol: string): string | null {
  if (!symbol.endsWith("#")) return null;
  let i = symbol.length - 2;
  if (symbol[i] === "`") {
    // A backticked name ends at its opening backtick; a backtick in it is written twice.
    for (i--; i >= 0; i--) {
      if (symbol[i] !== "`") continue;
      if (symbol[i - 1] === "`") i--;
      else break;
    }
    if (i < 0) return null;
  } else {
    while (i >= 0 && /[\w+\-$]/.test(symbol[i]!)) i--;
    i++;
  }
  const owner = symbol.slice(0, i);
  return owner.endsWith("#") || owner.endsWith("/") ? owner : null;
}
