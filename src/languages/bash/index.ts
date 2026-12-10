// bash and sh, read through tree-sitter: functions, the commands they run and the files they source.
import bashWasm from 'tree-sitter-bash/tree-sitter-bash.wasm' with { type: 'file' };
import { basename } from 'node:path';
import type { Node } from 'web-tree-sitter';
import { type Collector, type LanguageModule, NODE_LABELS } from '../contract.ts';
import { docOf, md5, named, normalizedHash, oneLine, spliced, syntaxTree } from '../kit.ts';
import { SQL_HOLE, sqlInCode } from '../sql/index.ts';
import { parseRepaired, repairedHeads, unparsedHeads } from './repair.ts';

// What the shell puts in a string or a here-document when it runs (Bash Reference Manual, "Shell
// Expansions"): each is a value the code does not state.
const EXPANSIONS = new Set(['expansion', 'simple_expansion', 'command_substitution', 'arithmetic_expansion', 'process_substitution']);

// A string's value as SQL reads it (CODE_GRAPH.md, "Data sources"): a double-quoted string or a
// here-document with each expansion as SQL_HOLE, a single-quoted string as written.
function stringValue(node: Node): string {
  if (node.type === 'raw_string') return node.text.slice(1, -1);
  const quoted = node.type === 'string' ? 1 : 0;
  return spliced(node, quoted, node.text.length - quoted, (c) => (EXPANSIONS.has(c.type) ? SQL_HOLE : null));
}

const SH_BUILTINS = new Set(
  'echo printf local export declare readonly return exit set unset shift cd test [ [[ true false read eval exec trap wait source . if then else fi for do done while case esac cat grep sed awk tr cut head tail sort uniq wc mkdir rm cp mv ln chmod touch date sleep command type jq git basename dirname xargs find tee env mktemp pwd kill ps sqlite3 node bash sh python3 curl gh'.split(
    ' ',
  ),
);

function stripQuotes(s: string): string {
  return s.replace(/^["']|["']$/g, '');
}

// bash has one flat function namespace: a function defined anywhere, even inside another, is a
// function of the whole shell once its definition runs (Bash Reference Manual, "Shell Functions"),
// so every function's parent is its file. The edges written in its body are its own.
function extractBash(root: Node, src: string, out: Collector, moduleSymbol: number): void {
  const heads = new Map(repairedHeads(root));
  const fn = (name: string, startLine: number, node: Node): number =>
    out.symbol({
      kind: NODE_LABELS.function,
      qualified_name: name,
      signature: `${name}()`,
      doc: docOf(node),
      start_line: startLine,
      end_line: node.endPosition.row + 1,
      body_hash: normalizedHash(node),
      exported: 1,
      parent: moduleSymbol,
    });
  // A function whose body tree-sitter cannot read is made from its head alone, in the file's order, so a
  // name defined twice is still held at its first definition; its node spans the lines the head's rule gives.
  const unparsed = unparsedHeads(root, src);
  const unparsedIds: number[] = [];
  const headNames = new Set(unparsed.map((h) => h.nameToken.startIndex));
  const srcLines = src.split('\n');
  const makeUnparsedUpTo = (index: number): void => {
    for (let i = unparsedIds.length; i < unparsed.length && unparsed[i]!.first.startIndex <= index; i++) {
      const h = unparsed[i]!;
      const start = h.first.startPosition.row;
      unparsedIds.push(
        out.symbol({
          kind: NODE_LABELS.function,
          qualified_name: h.name,
          signature: `${h.name}()`,
          doc: docOf(h.first),
          start_line: start + 1,
          end_line: h.endRow + 1,
          body_hash: md5(oneLine(srcLines.slice(start, h.endRow + 1).join('\n'))),
          exported: 1,
          parent: moduleSymbol,
        }),
      );
    }
  };
  // Inside an error, a node no parsed definition holds is owned by the unparsed function whose lines it starts on.
  const unparsedAt = (node: Node): number | undefined => {
    for (let i = unparsedIds.length - 1; i >= 0; i--) if (unparsed[i]!.endRow >= node.startPosition.row) return unparsedIds[i];
    return undefined;
  };
  // `base` is set while the walk is inside an error and no parsed definition: the scope there is the
  // unparsed function at the node's line, or `base` outside every one.
  const visit = (node: Node, outer: number, base?: number): void => {
    makeUnparsedUpTo(node.startIndex);
    const scope = base === undefined ? outer : (unparsedAt(node) ?? base);
    let inner = scope;
    let innerBase = base === undefined && node.isError ? scope : base;
    const t = node.type;
    const head = t === 'program' ? undefined : heads.get(node.startIndex);
    if (head) {
      // The body of a function whose head the repair left out: its outermost node.
      heads.delete(node.startIndex);
      inner = fn(head.name, head.start.row + 1, node);
      innerBase = undefined;
    }
    if (t === 'function_definition') {
      const n = node.childForFieldName('name')?.text;
      if (n) {
        inner = fn(n, node.startPosition.row + 1, node);
        innerBase = undefined;
      }
    } else if (t === 'command') {
      const nameNode = node.childForFieldName('name');
      const name = nameNode?.text;
      const args = named(node)
        .filter((c) => c.type !== 'command_name')
        .map((c) => stripQuotes(c.text));
      const line = node.startPosition.row + 1;
      if (name === 'source' || name === '.') {
        if (args[0]) out.edge(scope, 'sources', basename(args[0]), line);
      } else if (name && /\.sh$/.test(name)) out.edge(scope, 'runs', basename(name), line);
      else if ((name === 'bash' || name === 'sh') && args[0] && /\.sh$/.test(args[0])) {
        out.edge(scope, 'runs', basename(args[0]), line);
      } else if (name && /^[A-Za-z_][\w-]*$/.test(name) && !SH_BUILTINS.has(name) && !headNames.has(nameNode!.startIndex)) {
        // Placed where the command's name is written, as every call is; an unparsed head's name is no call.
        out.edge(scope, 'calls', name, line, null, undefined, undefined, undefined, nameNode!.startIndex);
      }
    } else if (t === 'string' || t === 'raw_string' || t === 'heredoc_body') {
      sqlInCode(stringValue(node), scope, node.startPosition.row + 1, node.endPosition.row + 1, out);
    }
    for (const c of named(node)) visit(c, inner, innerBase);
  };
  visit(root, moduleSymbol);
  makeUnparsedUpTo(Number.POSITIVE_INFINITY);
}

export const bash: LanguageModule = {
  name: 'bash',
  linguist: ['Shell'],
  endings: ['.sh', '.bash'],
  grammar: bashWasm,
  comment: 'hash',
  parse: parseRepaired,
  extract: (file, out) => extractBash(syntaxTree(file), file.src, out, file.module),
};
