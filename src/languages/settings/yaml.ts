// YAML files (Linguist's "YAML"), read through tree-sitter's YAML grammar: each key of a mapping is
// a key, its path the keys above it then its own, in each document of the file. A sequence is the
// one key that holds it, and nothing in it is a key. Keys count where they are written: a merge key
// (`<<`) is no key and an alias is not expanded. A scalar key is named by its text as written, its
// quotes taken off; a key that is a mapping, a sequence or an alias is none. A document whose top is
// not a mapping gives none.
import yamlWasm from '@tree-sitter-grammars/tree-sitter-yaml/tree-sitter-yaml.wasm' with { type: 'file' };
import type { Node } from 'web-tree-sitter';
import { named, startLine, syntaxTree } from '../kit.ts';
import { type SettingKey, settingsModule } from './keys.ts';
import { unquoted } from './quoted.ts';

const MAPPINGS = new Set(['block_mapping', 'flow_mapping']);
const SCALARS = new Set(['plain_scalar', 'double_quote_scalar', 'single_quote_scalar']);

/** The mapping a node holds past its anchor and tag, or null when it holds anything else. */
const mappingIn = (node: Node | null): Node | null => (node === null ? null : (named(node).find((c) => MAPPINGS.has(c.type)) ?? null));

/** A key's scalar past its anchor and tag, or null for a key that is a mapping, a sequence, an alias or empty. */
const scalarIn = (key: Node): Node | null => {
  const content = named(key).find((c) => c.type !== 'anchor' && c.type !== 'tag');
  return content !== undefined && SCALARS.has(content.type) ? content : null;
};

function mappingKeys(mapping: Node, above: readonly string[]): SettingKey[] {
  return named(mapping).flatMap((entry) => {
    // In a flow mapping, `{a, b: 1}`, an entry with no value is a key alone.
    const key = entry.type === 'flow_node' ? entry : entry.type === 'block_mapping_pair' || entry.type === 'flow_pair' ? entry.childForFieldName('key') : null;
    const scalar = key === null ? null : scalarIn(key);
    if (scalar === null || (scalar.type === 'plain_scalar' && scalar.text === '<<')) return [];
    const path = [...above, scalar.type === 'plain_scalar' ? scalar.text : unquoted(scalar.text)];
    const inner = entry === key ? null : mappingIn(entry.childForFieldName('value'));
    return [{ path, line: startLine(scalar) }, ...(inner === null ? [] : mappingKeys(inner, path))];
  });
}

export const yaml = settingsModule({
  name: 'yaml',
  linguist: ['YAML'],
  endings: ['.yml', '.yaml'],
  grammar: yamlWasm,
  keys: (file) =>
    named(syntaxTree(file))
      .filter((c) => c.type === 'document')
      .flatMap((document) => {
        const top = named(document).find((c) => c.type === 'block_node' || c.type === 'flow_node') ?? null;
        const mapping = mappingIn(top);
        return mapping === null ? [] : mappingKeys(mapping, []);
      }),
});
