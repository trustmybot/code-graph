// Perl, read by patterns: subs, constants and the packages they sit in.
import { type Collector, type ExtractedSymbol, type LanguageModule, NODE_LABELS } from '../contract.ts';
import { afterLastBanner, clip, DOC_MAX, md5, oneLine } from '../kit.ts';
import { perlCode } from './code.ts';

// The '#' comment block whose last row is right above row `at` (0-based),
// with no blank row between, from after its last banner line on; never the
// shebang.
function hashCommentDoc(lines: string[], at: number): string {
  const block: string[] = [];
  for (let i = at - 1; i >= 0 && /^\s*#/.test(lines[i]!) && !/^#!/.test(lines[i]!); i--) block.unshift(lines[i]!);
  return clip(oneLine(afterLastBanner(block).map((l) => l.replace(/^\s*#+/, ' ')).join(' ')), DOC_MAX);
}

// The rows of Perl code: POD blocks and everything after __END__/__DATA__
// blank out, so line numbers still match the file.
function perlCodeLines(src: string): string[] {
  const lines = src.split('\n');
  let pod = false;
  let done = false;
  return lines.map((l) => {
    if (done) return '';
    if (/^__(END|DATA)__\s*$/.test(l)) {
      done = true;
      return '';
    }
    if (pod) {
      if (/^=cut\b/.test(l)) pod = false;
      return '';
    }
    if (/^=[a-zA-Z]/.test(l)) {
      pod = !/^=cut\b/.test(l);
      return '';
    }
    return l;
  });
}

const PERL_CONST = /^\s*use\s+constant\s+(?:([A-Za-z_]\w*)\s*=>|(\{))/;
const PERL_BLOCK_KEY = /\s*['"]?([A-Za-z_]\w*)['"]?\s*=>/y;
// Code blocks Perl runs on its own (perlmod, "BEGIN, UNITCHECK, CHECK, INIT and END"), with `sub` or
// without: no code calls them, so they are no function.
const SPECIAL_BLOCKS = new Set(['BEGIN', 'UNITCHECK', 'CHECK', 'INIT', 'END']);
// Subs Perl's own lexer lets be written without `sub` at the start of a statement, `AUTOLOAD {…}`.
const BARE_SUBS = new Set(['AUTOLOAD', 'DESTROY']);
// A name, `Foo::bar` or `::bar` among them; a number or a version; a two-character operator; any other character.
const TOKEN = /(?:::)?[A-Za-z_]\w*(?:::\w+)*(?:::)?|v?\d[\d._]*|=>|->|\S/g;
// What before a word makes it a name, not a keyword: a sigil, an arrow, a reference.
const NOT_KEYWORD_AFTER = new Set(['$', '@', '%', '&', '*', '->', '\\', '#']);

type Token = { text: string; at: number; line: number };

// A named sub with a body: where its `sub` (or `method`) and its `{` are, and the row its `}` closes on.
type PerlSub = { name: string; start: number; at: number; brace: number; end: number };

// The tokens of Perl's code, with their 1-based rows.
function perlTokens(code: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let counted = 0;
  for (const m of code.matchAll(TOKEN)) {
    for (let k = counted; k < m.index; k++) if (code[k] === '\n') line++;
    counted = m.index;
    tokens.push({ text: m[0], at: m.index, line });
  }
  return tokens;
}

// `main::name`, `::name` and a bare name in `main` are all the bare name; a name written with `::` is
// already whole; any other is its package's.
function qualifiedSubName(name: string, pkg: string): string {
  const whole = name.includes('::') ? name : `${pkg}::${name}`;
  return whole.replace(/^(?:main)?::/, '');
}

// Every named sub with a body, by perlsub, perlmod and perlclass: `sub NAME` with any prototype,
// signature and attributes, then `{`; `AUTOLOAD {` and `DESTROY {` at a statement's start; and
// `method NAME` the same way inside a class. A sub is named for
// the package in force where it is written: a `package`'s or `class`'s block holding it, or the last
// `package NAME;` or `class NAME;` before it in its own block or a block around it. A sub written in
// another sub's body is still a name of its package. A forward declaration (`sub NAME;`), an anonymous sub
// and a special block are none.
function perlSubs(code: string): PerlSub[] {
  const tokens = perlTokens(code);
  const subs: PerlSub[] = [];
  type Frame = { pkg: string; inClass: boolean; sub?: PerlSub };
  const frames: Frame[] = [{ pkg: 'main', inClass: false }];
  const top = () => frames[frames.length - 1]!;
  const text = (k: number) => tokens[k]?.text ?? '';
  const isName = (k: number) => /^(?:::)?[A-Za-z_]/.test(text(k));
  // The token after the parentheses opened at `k`.
  const pastParens = (k: number): number => {
    let depth = 0;
    for (let j = k; j < tokens.length; j++) {
      if (text(j) === '(') depth++;
      else if (text(j) === ')' && --depth === 0) return j + 1;
    }
    return tokens.length;
  };
  // The token after any prototypes, signatures and attributes from `k` on, in any order.
  const pastSignature = (k: number): number => {
    let j = k;
    for (;;) {
      if (text(j) === '(') j = pastParens(j);
      else if (text(j) === ':' && isName(j + 1)) j = text(j + 2) === '(' ? pastParens(j + 2) : j + 2;
      else return j;
    }
  };
  for (let k = 0; k < tokens.length; k++) {
    const word = text(k);
    if (word === '{') {
      frames.push({ pkg: top().pkg, inClass: top().inClass });
      continue;
    }
    if (word === '}') {
      const frame = frames.length > 1 ? frames.pop()! : undefined;
      if (frame?.sub) frame.sub.end = tokens[k]!.line;
      continue;
    }
    const keyword = !NOT_KEYWORD_AFTER.has(text(k - 1)) && text(k + 1) !== '=>';
    if (!keyword) continue;
    if ((word === 'package' || word === 'class') && isName(k + 1)) {
      const pkg = text(k + 1).replace(/^(?:main)?::/, '') || 'main';
      let j = k + 2;
      if (/^v?\d/.test(text(j))) j++;
      if (word === 'class') j = pastSignature(j);
      const inClass = word === 'class';
      if (text(j) === ';') Object.assign(top(), { pkg, inClass });
      else if (text(j) === '{') frames.push({ pkg, inClass });
      else continue;
      k = j;
      continue;
    }
    const statementStart = k === 0 || [';', '{', '}'].includes(text(k - 1));
    const bare = BARE_SUBS.has(word) && statementStart && text(k + 1) === '{';
    if (bare || ((word === 'sub' || (word === 'method' && top().inClass)) && isName(k + 1))) {
      const j = bare ? k + 1 : pastSignature(k + 2);
      if (text(j) !== '{') continue;
      const name = bare ? word : text(k + 1);
      const frame: Frame = { pkg: top().pkg, inClass: top().inClass };
      if (!SPECIAL_BLOCKS.has(name)) {
        frame.sub = { name: qualifiedSubName(name, top().pkg), start: tokens[k]!.line, at: tokens[k]!.at, brace: tokens[j]!.at, end: 0 };
        subs.push(frame.sub);
      }
      frames.push(frame);
      k = j;
    }
  }
  const lastLine = code.split('\n').length;
  for (const sub of subs) if (sub.end === 0) sub.end = lastLine;
  return subs;
}

// The keys of a `use constant { A => ..., B => ... };` block opened at
// (row, col), each with its row: a key is a bareword or quoted name before
// `=>` at brace depth 1, first in the block or after a comma.
function perlConstantKeys(lines: string[], row: number, col: number): { keys: Array<[string, number]>; end: number } {
  const keys: Array<[string, number]> = [];
  let depth = 0;
  let expectKey = false;
  for (let i = row; i < lines.length; i++) {
    const line = lines[i]!;
    let quote: string | null = null;
    for (let j = i === row ? col : 0; j < line.length; j++) {
      const ch = line[j]!;
      if (quote) {
        if (ch === '\\') j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '#') break;
      if (depth === 1 && expectKey) {
        PERL_BLOCK_KEY.lastIndex = j;
        const m = PERL_BLOCK_KEY.exec(line);
        if (m) {
          keys.push([m[1]!, i]);
          j = PERL_BLOCK_KEY.lastIndex - 1;
          expectKey = false;
          continue;
        }
        if (!/\s/.test(ch)) expectKey = false;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{' || ch === '(' || ch === '[') {
        depth++;
        if (depth === 1) expectKey = true;
      } else if (ch === '}' || ch === ')' || ch === ']') {
        if (--depth === 0) return { keys, end: i };
      } else if (ch === ',' && depth === 1) expectKey = true;
    }
  }
  return { keys, end: lines.length - 1 };
}

// Perl: each named sub with a body is a function (perlSubs), and each
// `use constant NAME => ...` or `use constant { A => ..., B => ... }` name
// global variables. A leading underscore marks a name private (exported 0).
function extractPerl(src: string, out: Collector): void {
  const lines = perlCodeLines(src);
  const body = (from: number, to: number) =>
    md5(oneLine(lines.slice(from, to + 1).filter((l) => !/^\s*#/.test(l)).join('\n')));
  const exported = (name: string) => (/^_|::_/.test(name) ? 0 : 1);
  const found: Array<{ symbol: ExtractedSymbol; key?: string }> = [];
  for (const sub of perlSubs(perlCode(src))) {
    found.push({
      symbol: {
        kind: 'function',
        qualified_name: sub.name,
        signature: clip(oneLine(src.slice(sub.at, sub.brace)), 200),
        doc: hashCommentDoc(lines, sub.start - 1),
        start_line: sub.start,
        end_line: sub.end,
        body_hash: body(sub.start - 1, sub.end - 1),
        exported: exported(sub.name),
      },
      key: `function\u0000${sub.name}\u0000${sub.start}:${sub.at}`,
    });
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const constant = PERL_CONST.exec(line);
    if (!constant) continue;
    if (constant[1]) {
      const name = constant[1];
      let end = i;
      while (end < lines.length - 1 && !/;\s*(#.*)?$/.test(lines[end]!)) end++;
      found.push({
        symbol: {
          kind: NODE_LABELS.globalVariable,
          qualified_name: name,
          signature: clip(oneLine(lines.slice(i, end + 1).join(' ').replace(/^\s*use\s+constant\s+/, '').replace(/;\s*(#.*)?$/, '')), 200),
          doc: hashCommentDoc(lines, i),
          start_line: i + 1,
          end_line: end + 1,
          body_hash: body(i, end),
          exported: exported(name),
        },
      });
      continue;
    }
    const block = perlConstantKeys(lines, i, line.indexOf('{', constant.index + constant[0].length - 1));
    for (const [name, row] of block.keys) {
      found.push({
        symbol: {
          kind: NODE_LABELS.globalVariable,
          qualified_name: name,
          signature: clip(oneLine(lines[row]!).replace(/,$/, ''), 200),
          doc: hashCommentDoc(lines, row) || hashCommentDoc(lines, i),
          start_line: row + 1,
          end_line: row + 1,
          body_hash: md5(oneLine(lines[row]!)),
          exported: exported(name),
        },
      });
    }
    i = block.end;
  }
  found.sort((a, b) => a.symbol.start_line - b.symbol.start_line);
  for (const { symbol, key } of found) out.symbol(symbol, key);
}

export const perl: LanguageModule = {
  name: 'perl',
  linguist: ['Perl'],
  endings: ['.pl', '.pm'],
  comment: 'hash',
  extract: (file, out) => extractPerl(file.src, out),
};
