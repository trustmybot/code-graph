// Repairs of two gaps of tree-sitter-bash 0.25 (trustmybot/tmb#141), and the heads of the functions whose
// body still does not parse. bash takes any compound command as a function's body (Bash Reference Manual,
// "Shell Functions"), but the grammar takes only `{ }`, `( )`, `[[ ]]`, `(( ))` and `if`. A function whose body
// is a `for`, `select`, `while`, `until` or `case` command is an error in the tree, and the function is lost:
//
//   each() for x in "$@"; do echo "$x"; done
//
// The repair finds each such head, `name()`, `function name` or `function name()` followed by one of
// those keywords, in the grammar's own tokens around an error, and parses the file again with the heads
// left out of the text tree-sitter reads. The body then parses as the command it is, at its own lines
// and columns, and the head is kept beside the tree for the extractor to name the body's function. The
// second gap, a case pattern's quoted blank, is left out the same way (patternGapsIn below). The second
// tree is kept only when it has no more errors than the first.
import type { Node, Parser, Point, Range, Tree } from 'web-tree-sitter';

/** A function definition whose body the grammar does not take: its name, where it starts, and where its body starts. */
export interface Head {
  name: string;
  startIndex: number;
  start: Point;
  bodyStart: number;
  bodyPoint: Point;
}

const BODY_KEYWORDS = new Set(['for', 'select', 'while', 'until', 'case']);
// bash's reserved words (Bash Reference Manual, "Reserved Words"), which no function head starts with.
const RESERVED = new Set(['if', 'then', 'elif', 'else', 'fi', 'time', 'for', 'in', 'until', 'while', 'do', 'done', 'case', 'esac', 'coproc', 'select', 'function', '{', '}', '[[', ']]', '!']);
// A word with no quote, expansion or operator in it, as a function name is written.
const FUNCTION_NAME = /^[^\s$`'"\\;&|<>(){}]+$/;

const headsOf = new WeakMap<Tree, Map<number, Head>>();

/** The heads a repaired tree was parsed without, by the start of each one's body; empty for any other tree. */
export function repairedHeads(root: Node): ReadonlyMap<number, Head> {
  return headsOf.get(root.tree) ?? new Map();
}

function errorCount(node: Node): number {
  if (!node.hasError) return 0;
  let n = node.isError || node.isMissing ? 1 : 0;
  for (const child of node.children) if (child) n += errorCount(child);
  return n;
}

type Token = { node: Node; inError: boolean };

// The tree's tokens in order, comments and zero-width ones left out, each with whether it lies in an error.
function tokens(node: Node, inError: boolean, out: Token[]): Token[] {
  const err = inError || node.isError || node.isMissing;
  if (node.childCount === 0) {
    if (node.type !== 'comment' && node.endIndex > node.startIndex) out.push({ node, inError: err });
  } else {
    for (const child of node.children) if (child) tokens(child, err, out);
  }
  return out;
}

function headsIn(root: Node): Head[] {
  const found: Head[] = [];
  const toks = tokens(root, false, []);
  toks.forEach((keyword, i) => {
    if (!BODY_KEYWORDS.has(keyword.node.text)) return;
    let at = i - 1;
    const parens = toks[at]?.node.text === ')' && toks[at - 1]?.node.text === '(';
    if (parens) at -= 2;
    const name = toks[at];
    if (!name || !FUNCTION_NAME.test(name.node.text) || RESERVED.has(name.node.text)) return;
    const keywordBefore = toks[at - 1]?.node.text === 'function' ? toks[at - 1] : undefined;
    if (!keywordBefore && !parens) return;
    const head = toks.slice(keywordBefore ? at - 1 : at, i + 1);
    if (!head.some((t) => t.inError)) return;
    const first = head[0]!.node;
    found.push({ name: name.node.text, startIndex: first.startIndex, start: first.startPosition, bodyStart: keyword.node.startIndex, bodyPoint: keyword.node.startPosition });
  });
  return found;
}

/** A stretch of the file left out of the text tree-sitter reads. */
type Gap = { startIndex: number; start: Point; endIndex: number; end: Point };

// The second gap (trustmybot/tmb#141): in a case pattern, the grammar's scanner reads a word and the opening
// quote of a single-quoted part after it as one `extglob_pattern` token, and stops at the first blank inside
// the quotes, so the rest of the file pairs its quotes wrongly:
//
//   case $1 in --only=*' '*) shift ;; esac
//
// A pattern token holding an odd number of unescaped `'` has swallowed an opening quote. The blanks from its
// end to the closing quote are left out of the text tree-sitter reads; the pattern then reads as one word,
// at its own place.
function patternGapsIn(root: Node, src: string): Gap[] {
  const gaps: Gap[] = [];
  for (const { node, inError } of tokens(root, false, [])) {
    if (!inError || node.type !== 'extglob_pattern' || (node.text.replace(/\\./g, '').match(/'/g)?.length ?? 0) % 2 === 0) continue;
    const close = src.indexOf("'", node.endIndex);
    // The quoted part is on the pattern's own line; a quote further on belongs to other code.
    if (close < 0 || src.slice(node.endIndex, close).includes('\n')) continue;
    const { row, column } = node.endPosition;
    const at = (i: number): Point => ({ row, column: column + i - node.endIndex });
    for (const blanks of src.slice(node.endIndex, close).matchAll(/\s+/g)) {
      const from = node.endIndex + blanks.index;
      const to = from + blanks[0].length;
      gaps.push({ startIndex: from, start: at(from), endIndex: to, end: at(to) });
    }
  }
  return gaps;
}

const headGap = (h: Head): Gap => ({ startIndex: h.startIndex, start: h.start, endIndex: h.bodyStart, end: h.bodyPoint });

// The file's text but the gaps.
function outside(gaps: readonly Gap[]): Range[] {
  const ranges: Range[] = [];
  let from = { index: 0, point: { row: 0, column: 0 } };
  for (const g of [...gaps].sort((a, b) => a.startIndex - b.startIndex)) {
    ranges.push({ startIndex: from.index, startPosition: from.point, endIndex: g.startIndex, endPosition: g.start });
    from = { index: g.endIndex, point: g.end };
  }
  ranges.push({ startIndex: from.index, startPosition: from.point, endIndex: 0xffffffff, endPosition: { row: 0xffffffff, column: 0xffffffff } });
  return ranges;
}

/** The file's tree, repaired as above when that leaves no more errors, with the text it was parsed from. The caller deletes the tree. */
export function parseRepaired(parser: Parser, src: string): { tree: Tree; src: string } | null {
  const first = parser.parse(src);
  if (!first || !first.rootNode.hasError) return first ? { tree: first, src } : null;
  const original = first.rootNode;
  const found = new Map<number, Head>();
  const patternGaps = new Map<number, Gap>();
  let tree = first;
  while (tree.rootNode.hasError) {
    const fresh = headsIn(tree.rootNode).filter((h) => !found.has(h.bodyStart));
    const freshGaps = patternGapsIn(tree.rootNode, src).filter((g) => !patternGaps.has(g.startIndex));
    if (fresh.length === 0 && freshGaps.length === 0) break;
    for (const h of fresh) found.set(h.bodyStart, h);
    for (const g of freshGaps) patternGaps.set(g.startIndex, g);
    const next = parser.parse(src, null, { includedRanges: outside([...[...found.values()].map(headGap), ...patternGaps.values()]) });
    if (!next) break;
    if (tree !== first) tree.delete();
    tree = next;
  }
  if (tree === first) return { tree, src };
  if (errorCount(tree.rootNode) > errorCount(original)) {
    tree.delete();
    return { tree: first, src };
  }
  first.delete();
  headsOf.set(tree, found);
  return { tree, src };
}

/** A function head tree-sitter left in an error, whose body does not parse: its name, its first token, and the last row (from 0) its node reaches. */
export interface UnparsedHead {
  name: string;
  first: Node;
  nameToken: Node;
  endRow: number;
}

// The tokens after which a new command starts on the same line (Bash Reference Manual, "Lists of
// Commands", "Compound Commands"); a token on an earlier line ends the command before it too.
const COMMAND_START = new Set([';', ';;', ';&', ';;&', '&', '&&', '||', '|', '|&', '{', '(', '`', '$(', 'do', 'then', 'else', 'elif', '!']);

const startsCommand = (prev: Token | undefined, first: Node): boolean =>
  !prev || prev.node.endPosition.row < first.startPosition.row || COMMAND_START.has(prev.node.text);

const isName = (t: Token | undefined): t is Token => !!t && t.node.type === 'word' && FUNCTION_NAME.test(t.node.text) && !t.node.text.startsWith('#') && !RESERVED.has(t.node.text);

function outermostError(node: Node): Node {
  let top = node;
  for (let at: Node | null = node; at; at = at.parent) if (at.isError) top = at;
  return top;
}

/**
 * The function heads that tree-sitter's own tokens show at the start of a command inside an error node:
 * `name ( )` with the `(` in the error, or `function name` and `function name ( )` with the `function` in it,
 * neither a parsed definition's own. A word in a string, a here-document or a comment is in a token of its
 * own and is never one. Each head's node ends on the line before the next function definition, parsed or
 * not, or at the end of the outermost error holding the head, whichever comes first.
 */
export function unparsedHeads(root: Node, src: string): UnparsedHead[] {
  if (!root.hasError) return [];
  const toks = tokens(root, false, []);
  const found: { name: string; first: Node; nameToken: Node; inError: Node }[] = [];
  const parens = /[ \t]*\([ \t]*\)/y;
  toks.forEach((tok, i) => {
    const t = tok.node;
    if (t.text === 'function') {
      // In an error tree-sitter may read `function` as a plain word; a parsed definition's own keyword is never one.
      const name = toks[i + 1];
      if (tok.inError && t.parent?.type !== 'function_definition' && isName(name) && startsCommand(toks[i - 1], t)) {
        found.push({ name: name.node.text, first: t, nameToken: name.node, inError: t });
      }
      return;
    }
    // `name ( )`: in an error the `(` and `)` may be read as the start of a longer word, but no unquoted word
    // starts with either, so the token after the name starts with `(` and the text there is `(`, blanks, `)`.
    const paren = toks[i + 1];
    if (!isName(tok) || toks[i - 1]?.node.text === 'function') return;
    parens.lastIndex = t.endIndex;
    if (!parens.test(src)) return;
    if (!paren?.inError || !paren.node.text.startsWith('(') || paren.node.parent?.type === 'function_definition') return;
    if (startsCommand(toks[i - 1], t)) found.push({ name: t.text, first: t, nameToken: t, inError: paren.node });
  });
  // Where every function definition starts, parsed, repaired or not.
  const starts = [
    ...root.descendantsOfType('function_definition').flatMap((n) => (n ? [{ index: n.startIndex, row: n.startPosition.row }] : [])),
    ...[...repairedHeads(root).values()].map((h) => ({ index: h.startIndex, row: h.start.row })),
    ...found.map((h) => ({ index: h.first.startIndex, row: h.first.startPosition.row })),
  ].sort((a, b) => a.index - b.index);
  return found.map((h) => {
    const row = h.first.startPosition.row;
    const next = starts.find((s) => s.index > h.first.startIndex);
    const errorEnd = outermostError(h.inError).endPosition.row;
    const endRow = Math.max(row, next ? Math.min(errorEnd, next.row - 1) : errorEnd);
    return { name: h.name, first: h.first, nameToken: h.nameToken, endRow };
  });
}
