// A quoted key's text as its format reads it, for the formats whose keys may be quoted strings:
// JSON, YAML and TOML. A double-quoted key's escapes are YAML's, of which JSON's and TOML's are a
// subset; a single-quoted key has no escapes but YAML's `''` for one quote. An escape none of them
// knows is kept as written.

const SINGLE_ESCAPES: Readonly<Record<string, string>> = {
  '0': '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  '\t': '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\x85',
  _: '\xa0',
  L: '\u2028',
  P: '\u2029',
};

const HEX_DIGITS: Readonly<Record<string, number>> = { x: 2, u: 4, U: 8 };

function unescaped(body: string): string {
  return body.replace(/\\(?:([xuU])([0-9A-Fa-f]*)|([\s\S]))/g, (whole, hex: string | undefined, digits: string | undefined, single: string | undefined) => {
    if (single !== undefined) return SINGLE_ESCAPES[single] ?? whole;
    const width = HEX_DIGITS[hex!]!;
    if (digits!.length < width) return whole;
    const code = Number.parseInt(digits!.slice(0, width), 16);
    return code > 0x10ffff ? whole : String.fromCodePoint(code) + digits!.slice(width);
  });
}

/** A quoted key's name: its text without its quotes, its escapes read; a key the grammar left unclosed loses only the quote it opens with. */
export function unquoted(text: string): string {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return text;
  const body = text.length > 1 && text.endsWith(quote) ? text.slice(1, -1) : text.slice(1);
  return quote === '"' ? unescaped(body) : body.replaceAll("''", "'");
}
