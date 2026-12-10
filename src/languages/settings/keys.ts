// The part every settings format shares (CODE_GRAPH.md, "Settings keys"): a format's module lists
// the keys of a file, each by its path and line, and this turns them into `setting` nodes. No value
// is ever stored: a node holds the key's name and line only.
import { type LanguageModule, NODE_LABELS, type SourceFile } from '../contract.ts';
import { md5 } from '../kit.ts';

/** One key as a format reads it: its path in the file, outermost part first, and the line it is written on. */
export type SettingKey = { path: readonly string[]; line: number };

/** A settings format: a language module with no rules of its own but the keys it reads from a file. */
export type SettingsFormat = Omit<LanguageModule, 'extract' | 'comment' | 'keysOnly'> & { keys(file: SourceFile): SettingKey[] };

// A part is written as it is unless it would read as more than one part, or as a quoted one: then
// it is quoted as a JSON string, so two different paths never share a name.
const writtenPart = (part: string): string => (part === '' || /[".]/.test(part) ? JSON.stringify(part) : part);

/** A key's qualified name: its path's parts joined by a dot, `server.port`; a part that holds a dot or a quote is quoted, `"a.b".c`. */
export function settingName(path: readonly string[]): string {
  return path.map(writtenPart).join('.');
}

/** The language module of a settings format: each key it lists is one `setting` node, its parent the key above it. */
export function settingsModule(format: SettingsFormat): LanguageModule {
  const { keys, ...module } = format;
  return {
    ...module,
    comment: 'hash',
    keysOnly: 1,
    extract: (file, out) => {
      // The file's leading comment may hold a value, such as a key commented out: the file keeps no doc, so its summary is empty.
      out.symbols[file.module]!.doc = '';
      // A key written twice is one node, at its first line; a key comes after the key above it, so its parent's row is known.
      const first = new Map<string, SettingKey>();
      for (const key of [...keys(file)].sort((a, b) => a.line - b.line)) {
        const name = settingName(key.path);
        if (!first.has(name)) first.set(name, key);
      }
      const ids = new Map<string, number>();
      for (const [name, key] of [...first].sort(([, a], [, b]) => a.path.length - b.path.length || a.line - b.line)) {
        let parent = file.module;
        for (let depth = key.path.length - 1; depth > 0; depth--) {
          const above = ids.get(settingName(key.path.slice(0, depth)));
          if (above !== undefined) {
            parent = above;
            break;
          }
        }
        const id = out.symbol({
          kind: NODE_LABELS.setting,
          qualified_name: name,
          signature: '',
          doc: '',
          start_line: key.line,
          end_line: key.line,
          body_hash: md5(name),
          exported: 0,
          parent,
        });
        ids.set(name, id);
      }
    },
  };
}
