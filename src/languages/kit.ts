// Helpers every language's rules may use, with no language's rules of their own: hashing,
// clipping, the doc comment above a definition and a definition's signature.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { SourceFile } from './contract.ts';

export const STOPWORDS = new Set(
  'a an the and or of to in on for with by is are was were be been when where what which who how why does do did it its this that these those from as at into per not no than then there their them our we you i set get'.split(
    ' ',
  ),
);

export const md5 = (s: string): string => createHash('md5').update(s).digest('hex');

export const DOC_MAX = 1000;

export function splitWords(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .toLowerCase()
    .trim();
}

export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** A node's first and last line, counted from 1. */
export const startLine = (n: Node): number => n.startPosition.row + 1;
export const endLine = (n: Node): number => n.endPosition.row + 1;

/** Every folder that holds one of the files, and each folder above it, up to the repo's root ("."). */
export function foldersOf(files: Iterable<string>): Set<string> {
  const out = new Set<string>(['.']);
  for (const file of files) for (let d = path.posix.dirname(file); d !== '.' && !out.has(d); d = path.posix.dirname(d)) out.add(d);
  return out;
}

/** The node type most grammars give a comment; a grammar with others names its own. */
const COMMENT_TYPES: readonly string[] = ['comment'];

export function normalizedHash(node: Node, commentTypes: readonly string[] = COMMENT_TYPES): string {
  const base = node.startIndex;
  let text = node.text;
  const comments = node
    .descendantsOfType([...commentTypes])
    .filter((c): c is Node => c !== null)
    .sort((a, b) => b.startIndex - a.startIndex);
  for (const c of comments) text = text.slice(0, c.startIndex - base) + text.slice(c.endIndex - base);
  return md5(oneLine(text));
}

// A comment line that is only a rule: after its marker, three or more of
// -=#*_~/ and spaces, e.g. `# -----` or `// ====`.
export function isRuleLine(line: string): boolean {
  const rest = line
    .replace(/^\s*(\/\*\*?|\/\/|#|\*)/, '')
    .replace(/\*\/\s*$/, '')
    .trim();
  return rest.length >= 3 && /^[-=#*_~/ ]+$/.test(rest);
}

// A rule line, or a framed title: three or more of one of - or =, then text,
// then three or more of the same, e.g. `# --- Section ---`.
export function isBannerLine(line: string): boolean {
  if (isRuleLine(line)) return true;
  const rest = line
    .replace(/^\s*(\/\*\*?|\/\/|#|\*)/, '')
    .replace(/\*\/\s*$/, '')
    .trim();
  return /^([-=])\1{2,}\s*\S.*?\s*\1{3,}$/.test(rest);
}

export function afterLastBanner(lines: string[]): string[] {
  let last = -1;
  lines.forEach((l, i) => {
    if (isBannerLine(l)) last = i;
  });
  return lines.slice(last + 1);
}

// The comment block whose last row is the row right above a definition (or
// above its export, or its first decorator), with no blank row between, from
// after its last banner line on; '' when nothing follows that banner.
// `commentTypes` are the grammar's node types for a comment.
export function docOf(node: Node, commentTypes: readonly string[] = COMMENT_TYPES): string {
  const anchor = node.parent?.type === 'export_statement' ? node.parent : node;
  const blocks: string[] = [];
  let edge = anchor.startPosition.row;
  let prev = before(anchor);
  // A grammar that writes a member's decorators as its siblings puts its doc above the first one.
  while (prev?.type === 'decorator') {
    edge = prev.startPosition.row;
    prev = before(prev);
  }
  while (prev && commentTypes.includes(prev.type) && prev.endPosition.row === edge - 1 && startsItsLine(prev)) {
    blocks.unshift(prev.text);
    edge = prev.startPosition.row;
    prev = before(prev);
  }
  const lines = afterLastBanner(blocks.flatMap((block) => block.split('\n')));
  const raw = lines
    .map((l) =>
      l
        .replace(/\*\//g, ' ')
        .replace(/^\s*(\/\*\*?|\*|\/\/+|#+)/gm, ' '),
    )
    .join(' ');
  return clip(oneLine(raw), DOC_MAX);
}

// Whether only blanks come before `node` on its first row: a comment after code on its line is a
// note on that line, never the doc of what follows (trustmybot/code-graph#10).
function startsItsLine(node: Node): boolean {
  let root: Node = node;
  while (root.parent) root = root.parent;
  const lineStart = node.startIndex - node.startPosition.column;
  return /^\s*$/.test(root.text.slice(Math.max(0, lineStart - root.startIndex), node.startIndex - root.startIndex));
}

// The named node before `node`. A block that starts at its first statement, as Python's does,
// leaves a comment above that statement to the block's parent, so a first statement looks there.
function before(node: Node): Node | null {
  let at = node;
  while (!at.previousNamedSibling && at.parent && at.parent.startIndex === at.startIndex) at = at.parent;
  return at.previousNamedSibling;
}

// A definition's text up to its body, on one line, without the comments written before the
// body among the definition's own children, such as one above a Python class's first statement.
export function signatureOf(node: Node, src: string, commentTypes: readonly string[] = COMMENT_TYPES): string {
  const body = node.childForFieldName('body');
  const end = body ? body.startIndex : Math.min(node.endIndex, node.startIndex + 160);
  let text = '';
  let at = node.startIndex;
  for (const c of named(node)) {
    if (c.startIndex >= end) break;
    if (!commentTypes.includes(c.type)) continue;
    text += src.slice(at, c.startIndex);
    at = c.endIndex;
  }
  return clip(oneLine(text + src.slice(at, end)), 200);
}
export function named(node: Node): Node[] {
  return node.namedChildren.filter((c): c is Node => c !== null);
}

// A long receiver expression is clipped with a trailing ellipsis so the edge
// stays a member call yet can match no `${type}.${method}` name.
export const memberHint = (receiver: string): string =>
  receiver.length < 40 || /^[\w$]+$/.test(receiver) ? receiver : `${receiver.slice(0, 39)}…`;

/** The syntax tree of a file whose language has a grammar; a parse that gave none is a bug. */
export const syntaxTree = (file: SourceFile): Node => {
  if (!file.root) throw new Error(`no syntax tree for ${file.relPath}`);
  return file.root;
};

// The text of `node` from offset `from` to `to` (both within it, relative to its start), with each
// named child `replace` gives a text for put in its place; for a language to read a string's value
// with each interpolated part put as one word.
export function spliced(node: Node, from: number, to: number, replace: (child: Node) => string | null): string {
  let text = '';
  let at = node.startIndex + from;
  const end = node.startIndex + to;
  for (const c of named(node)) {
    if (c.startIndex < at || c.endIndex > end) continue;
    const put = replace(c);
    if (put === null) continue;
    text += node.text.slice(at - node.startIndex, c.startIndex - node.startIndex) + put;
    at = c.endIndex;
  }
  return text + node.text.slice(at - node.startIndex, end - node.startIndex);
}
