// The functions a macro's expansion defines (trustmybot/tmb#431), from clangd's document symbols
// (`textDocument/documentSymbol`): the parser expands no macro, so a function only an expansion
// defines, such as a test macro's body or the functions a generator macro writes, is no node of
// its own. The rule reads only the symbols' kinds, tags, nesting and ranges, never a macro's name:
// - clangd lists a macro call as a symbol of kind Macro, named after the macro, holding what its
//   expansion declares. A function, method or constructor directly under it that clangd tags a
//   Definition is a macro-made function: a node with clangd's name and lines.
// - A member of a class under the macro call is none: the class is no node either, and its
//   constructors, operators and deleted members are boilerplate of the expansion.
// - A symbol tagged only a Declaration is none: it defines nothing.
// - A parser node of the same name that starts on the symbol's first line is the function already:
//   the macro only wraps a written function, and nothing is added.
// - A parser node over exactly the symbol's lines under another name is the macro call read as a
//   function named after the macro: it takes clangd's name, and no second node is made.
// - An answer with no tags at all, as an older clangd's, adds nothing: a declaration cannot be told
//   from a definition.
import type { MadeNode } from '../contract.ts';

type Position = { line: number; character: number };

/** One symbol of clangd's hierarchical `textDocument/documentSymbol` answer. */
export type DocumentSymbol = {
  name: string;
  kind: number;
  detail?: string;
  range: { start: Position; end: Position };
  tags?: readonly number[];
  children?: readonly DocumentSymbol[];
};

/** A node the parser made in the file: its index among the tool's nodes, its own name and its lines, from 1. */
export type ParserNode = { index: number; name: string; start: number; end: number };

/** LSP's symbol kinds the rule reads (SymbolKind). */
const METHOD = 6;
const CONSTRUCTOR = 9;
const FUNCTION = 12;
/** clangd's kind for a macro call (LSP's SymbolKind.TypeParameter, which clangd gives a macro). */
const MACRO = 15;
/** clangd's tag for a symbol it holds a definition of (its extension of LSP's SymbolTag). */
const DEFINITION = 19;

/** The last part of a qualified C++ name, `a::b`. */
const ownName = (name: string): string => name.split('::').at(-1)!;

/**
 * The nodes the file's macro calls make, by the rule at the head of the file: `symbols` is clangd's
 * answer for the file, `nodes` the parser's nodes in it. `untagged` is set on an answer that has
 * symbols and no tags, which adds nothing.
 */
export function macroFunctions(path: string, symbols: readonly DocumentSymbol[] | null, nodes: readonly ParserNode[]): { made: MadeNode[]; untagged: boolean } {
  const all: DocumentSymbol[] = [];
  const walk = (list: readonly DocumentSymbol[]): void => {
    for (const s of list) {
      all.push(s);
      walk(s.children ?? []);
    }
  };
  // A flat answer (SymbolInformation, with no range of its own) has no nesting to read.
  const tree = (symbols ?? []).filter((s) => s.range !== undefined);
  walk(tree);
  if (all.length === 0) return { made: [], untagged: false };
  if (!all.some((s) => s.tags !== undefined)) return { made: [], untagged: true };
  const made: MadeNode[] = [];
  const renamed = new Set<number>();
  for (const call of all) {
    if (call.kind !== MACRO) continue;
    for (const s of call.children ?? []) {
      if (s.kind !== FUNCTION && s.kind !== METHOD && s.kind !== CONSTRUCTOR) continue;
      if (!s.tags?.includes(DEFINITION)) continue;
      const start = s.range.start.line + 1;
      const end = s.range.end.line + 1;
      const own = ownName(s.name);
      if (nodes.some((n) => n.name === own && n.start === start)) continue;
      const name = s.name.split('::').join('.');
      const kind = s.kind === FUNCTION ? 'function' : 'method';
      const same = nodes.find((n) => n.start === start && n.end === end && n.name !== own && !renamed.has(n.index));
      if (same) {
        renamed.add(same.index);
        made.push({ node: same.index, name, kind });
      } else {
        made.push({ path, name, kind, start, end, signature: `${s.name}${s.detail === undefined ? '' : ` ${s.detail}`}` });
      }
    }
  }
  return { made, untagged: false };
}
