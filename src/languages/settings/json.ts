// JSON files and JSON with Comments (Linguist's "JSON" and "JSON with Comments"), read through
// tree-sitter's JSON grammar, which takes comments as extras: each key of an object is a key, its
// path the keys above it then its own. An array is the one key that holds it, and nothing in it is
// a key. A file whose top is not an object gives none.
import jsonWasm from 'tree-sitter-json/tree-sitter-json.wasm' with { type: 'file' };
import type { Node } from 'web-tree-sitter';
import { named, startLine, syntaxTree } from '../kit.ts';
import { type SettingKey, settingsModule } from './keys.ts';
import { unquoted } from './quoted.ts';

function objectKeys(object: Node, above: readonly string[]): SettingKey[] {
  return named(object)
    .filter((c) => c.type === 'pair')
    .flatMap((pair) => {
      const key = pair.childForFieldName('key');
      if (key?.type !== 'string') return [];
      const path = [...above, unquoted(key.text)];
      const value = pair.childForFieldName('value');
      return [{ path, line: startLine(key) }, ...(value?.type === 'object' ? objectKeys(value, path) : [])];
    });
}

export const json = settingsModule({
  name: 'json',
  linguist: ['JSON', 'JSON with Comments'],
  endings: ['.json', '.jsonc'],
  grammar: jsonWasm,
  keys: (file) =>
    named(syntaxTree(file))
      .filter((c) => c.type === 'object')
      .flatMap((object) => objectKeys(object, [])),
});
