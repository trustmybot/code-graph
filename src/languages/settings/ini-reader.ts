// The one reader of INI files (Linguist's "INI"), by the rules of pytest's iniconfig, which the
// pytest module reads its config with and the settings module reads keys with: `[name]` opens a
// section, `key = value` or `key: value` sets a key at whichever of `=` and `:` comes first, an
// indented line continues the last key's value on a new line, and a line whose first character
// past its indent is `#` or `;` is a comment. A key before any section is at the file's top.

/** A section's head: its name, or null when the line opens with `[` and does not close it. */
export type IniSection = { name: string | null; line: number };

/** A key: the section it is under (null at the file's top), its name, its value and its line. */
export type IniKey = { section: IniSection | null; key: string; value: string; line: number };

/** An INI file's sections and keys, each in the order the file writes them, lines counted from 1. */
export type IniFile = { sections: IniSection[]; keys: IniKey[] };

export function readIni(text: string): IniFile {
  const sections: IniSection[] = [];
  const keys: IniKey[] = [];
  let current: IniSection | null = null;
  let last: IniKey | null = null;
  text.split(/\r?\n/).forEach((raw, index) => {
    const first = raw.trimStart()[0];
    if (first === undefined || first === "#" || first === ";") return;
    const line = raw.trimEnd();
    if (line.startsWith("[")) {
      const head = line.split(/[#;]/)[0]!.trimEnd();
      current = { name: head.endsWith("]") ? head.slice(1, -1) : null, line: index + 1 };
      sections.push(current);
      last = null;
    } else if (/^\s/.test(line)) {
      if (last !== null) last.value = `${last.value}\n${line.trim()}`;
    } else {
      const eq = line.indexOf("=");
      const split = eq !== -1 && !line.slice(0, eq).includes(":") ? eq : line.indexOf(":");
      // A line with neither is no key, and the key above keeps its continuation lines.
      if (split === -1) return;
      last = { section: current, key: line.slice(0, split).trim(), value: line.slice(split + 1).trim(), line: index + 1 };
      keys.push(last);
    }
  });
  return { sections, keys };
}
