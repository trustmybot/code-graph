// Perl's code apart from its text: the source with every character that is not code (POD, comments,
// everything after __END__ or __DATA__, here-document bodies, and the inside of quoted strings, quote-like
// operators and regexes) turned into a space. Newlines stay, so offsets and line numbers still match the file.

// The quote-like operators of perlop, "Quote and Quote-like Operators"; the last three take two parts.
const QUOTE_OPS = new Set(['q', 'qq', 'qw', 'qr', 'm', 's', 'tr', 'y']);
const TWO_PARTS = new Set(['s', 'tr', 'y']);
const CLOSING: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };
// Words after which a term, not an operator, comes, so a `/` there opens a regex.
const TERM_AFTER = new Set(['and', 'or', 'not', 'xor', 'if', 'elsif', 'unless', 'while', 'until', 'return', 'split', 'grep', 'map', 'join', 'push', 'unshift', 'when', 'x', 'lt', 'gt', 'le', 'ge', 'eq', 'ne', 'cmp']);
// Characters after which a term comes: an operator or an opening bracket.
const TERM_AFTER_CHAR = new Set([...'(,=!~{;[|&?:+-*<>^.%']);

export function perlCode(src: string): string {
  const out = src.split('');
  const n = src.length;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  // The index after the delimiter closing a run opened just before `from`; brackets nest, a backslash escapes.
  const closeOf = (from: number, open: string): number => {
    const close = CLOSING[open] ?? open;
    let depth = 1;
    for (let j = from; j < n; j++) {
      const c = src[j]!;
      if (c === '\\') j++;
      else if (c === close && --depth === 0) return j + 1;
      else if (c === open && open !== close) depth++;
    }
    return n;
  };
  const lineEnd = (from: number) => {
    const j = src.indexOf('\n', from);
    return j < 0 ? n : j;
  };
  // A quoted run opened by `open` at `at`: its inside blanked; the index after it.
  const quoted = (at: number, open: string): number => {
    const end = closeOf(at + 1, open);
    blank(at + 1, end - 1);
    return end;
  };
  const skipSpace = (from: number) => {
    let j = from;
    while (j < n && /\s/.test(src[j]!)) j++;
    return j;
  };

  let heredocs: Array<{ tag: string; indented: boolean }> = [];
  let last = ''; // the last significant code character, or 'w' after a word
  let lastWord = '';
  let i = 0;
  let lineStart = true;
  while (i < n) {
    if (lineStart) {
      lineStart = false;
      if (src[i] === '=' && /[A-Za-z]/.test(src[i + 1] ?? '')) {
        let j = i;
        while (j < n && !/^=cut\b/.test(src.slice(j, j + 5))) j = lineEnd(j) + 1;
        const end = Math.min(lineEnd(j), n);
        blank(i, end);
        i = end;
        continue;
      }
      if (/^__(END|DATA)__\b/.test(src.slice(i, i + 9))) {
        blank(i, n);
        break;
      }
    }
    const ch = src[i]!;
    const before = src[i - 1] ?? '';
    if (ch === '\n') {
      i++;
      lineStart = true;
      for (const doc of heredocs) {
        while (i < n) {
          const end = lineEnd(i);
          const row = src.slice(i, end).replace(/\r$/, '');
          blank(i, end);
          i = end + 1;
          if ((doc.indented ? row.trimStart() : row) === doc.tag) break;
        }
      }
      heredocs = [];
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '#' && before !== '$') {
      const end = lineEnd(i);
      blank(i, end);
      i = end;
      continue;
    }
    if ((ch === '"' || ch === "'" || ch === '`') && before !== '$') {
      i = quoted(i, ch);
      last = '"';
      continue;
    }
    if (/[A-Za-z_]/.test(ch) && !/\w/.test(before)) {
      const word = /[A-Za-z_]\w*/y;
      word.lastIndex = i;
      const w = word.exec(src)![0];
      const after = i + w.length;
      const named = /[$@%&*:-]/.test(before) || (before === '>' && src[i - 2] === '-') || (last === 'w' && lastWord === 'sub');
      if (QUOTE_OPS.has(w) && !named) {
        const at = skipSpace(after);
        const d = src[at] ?? '';
        const delimiter = d !== '' && !/[\w\s;)\]}>]/.test(d) && !(d === '=' && src[at + 1] === '>') && !(d === '#' && at > after);
        if (delimiter) {
          let end = quoted(at, d);
          if (TWO_PARTS.has(w)) {
            if (CLOSING[d]) {
              const second = skipSpace(end);
              end = quoted(second, src[second] ?? d);
            } else end = quoted(end - 1, d);
          }
          while (end < n && /[a-z]/.test(src[end]!)) end++;
          last = '"';
          i = end;
          continue;
        }
      }
      last = 'w';
      // A variable's or a method's name is a term, never an operator such as `x`.
      lastWord = named ? '' : w;
      i = after;
      continue;
    }
    if (ch === '<' && src[i + 1] === '<') {
      const doc = /<<(~?)(?:"([^"\n]*)"|'([^'\n]*)'|([A-Za-z_]\w*))/y;
      doc.lastIndex = i;
      const m = doc.exec(src);
      if (m) {
        heredocs.push({ tag: m[2] ?? m[3] ?? m[4]!, indented: m[1] === '~' });
        blank(i + 2, doc.lastIndex);
        last = '"';
        i = doc.lastIndex;
        continue;
      }
    }
    if (ch === '/' && (last === '' || (last === 'w' ? TERM_AFTER.has(lastWord) : TERM_AFTER_CHAR.has(last)))) {
      let end = quoted(i, '/');
      while (end < n && /[a-z]/.test(src[end]!)) end++;
      last = '"';
      i = end;
      continue;
    }
    last = ch;
    i++;
  }
  return out.join('');
}
