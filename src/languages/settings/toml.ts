// TOML files (Linguist's "TOML"), read through tree-sitter's TOML grammar: each key of a table or an
// inline table is a key, its path the keys above it then its own, so a dotted key `a.b = 1` and a
// table head `[a.b]` each give `a` and `a.b`. An array, and an array of tables `[[x]]`, is the one
// key that holds it, and nothing in it is a key: not the keys of each `[[x]]`, nor a table `[x.y]`
// that extends its last element.
import tomlWasm from '@tree-sitter-grammars/tree-sitter-toml/tree-sitter-toml.wasm' with { type: 'file' };
import type { Node } from 'web-tree-sitter';
import { named, startLine, syntaxTree } from '../kit.ts';
import { type SettingKey, settingName, settingsModule } from './keys.ts';
import { unquoted } from './quoted.ts';

const KEYS = new Set(['bare_key', 'quoted_key', 'dotted_key']);

/** The parts a key is written with: one for a bare or quoted key, each of a dotted key's. */
function keyParts(key: Node): string[] {
  if (key.type === 'dotted_key') return named(key).flatMap(keyParts);
  if (key.type === 'quoted_key') return [unquoted(key.text)];
  return key.type === 'bare_key' ? [key.text] : [];
}

/** The key a pair or a table head writes, or null when the grammar found none. */
const keyOf = (node: Node): Node | null => named(node).find((c) => KEYS.has(c.type)) ?? null;

/** Each path a key written at `line` makes, from the first part past `above` to the whole key. */
function pathsOf(above: readonly string[], parts: readonly string[], line: number): SettingKey[] {
  return parts.map((_, i) => ({ path: [...above, ...parts.slice(0, i + 1)], line }));
}

function pairKeys(pair: Node, above: readonly string[]): SettingKey[] {
  const key = keyOf(pair);
  const parts = key === null ? [] : keyParts(key);
  if (parts.length === 0) return [];
  const path = [...above, ...parts];
  const value = named(pair).at(-1);
  const inner = value?.type === 'inline_table' ? named(value).filter((c) => c.type === 'pair') : [];
  return [...pathsOf(above, parts, startLine(key!)), ...inner.flatMap((p) => pairKeys(p, path))];
}

function tomlKeys(root: Node): SettingKey[] {
  // The arrays of tables written so far, by name: a head under one is inside a list.
  const arrays = new Set<string>();
  const underArray = (path: readonly string[], upTo: number): boolean => path.slice(0, upTo).some((_, i) => arrays.has(settingName(path.slice(0, i + 1))));
  return named(root).flatMap((child) => {
    if (child.type === 'pair') return pairKeys(child, []);
    if (child.type !== 'table' && child.type !== 'table_array_element') return [];
    const head = keyOf(child);
    const path = head === null ? [] : keyParts(head);
    if (path.length === 0) return [];
    if (child.type === 'table_array_element') {
      if (underArray(path, path.length - 1)) return [];
      arrays.add(settingName(path));
      return pathsOf([], path, startLine(head!));
    }
    if (underArray(path, path.length)) return [];
    const pairs = named(child).filter((c) => c.type === 'pair');
    return [...pathsOf([], path, startLine(head!)), ...pairs.flatMap((p) => pairKeys(p, path))];
  });
}

export const toml = settingsModule({
  name: 'toml',
  linguist: ['TOML'],
  endings: ['.toml'],
  grammar: tomlWasm,
  keys: (file) => tomlKeys(syntaxTree(file)),
});
