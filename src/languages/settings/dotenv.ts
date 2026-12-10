// `.env` files (Linguist's "Dotenv"), read through tree-sitter's bash grammar, which code-graph carries for
// bash: each name the file assigns at its top, as `KEY=value` or `export KEY=value`, is a key. A
// line bash does not read as an assignment, such as `KEY = value` or `KEY=value command`, is none.
import bashWasm from 'tree-sitter-bash/tree-sitter-bash.wasm' with { type: 'file' };
import type { Node } from 'web-tree-sitter';
import { named, startLine, syntaxTree } from '../kit.ts';
import { type SettingKey, settingsModule } from './keys.ts';

/** The assignments a statement at the file's top makes: its own, those of a line of several, and those of an `export`. */
function assignments(statement: Node): Node[] {
  if (statement.type === 'variable_assignment') return [statement];
  if (statement.type === 'variable_assignments') return named(statement).filter((c) => c.type === 'variable_assignment');
  if (statement.type === 'declaration_command' && statement.firstChild?.text === 'export') return named(statement).filter((c) => c.type === 'variable_assignment');
  return [];
}

function dotenvKeys(root: Node): SettingKey[] {
  return named(root)
    .flatMap(assignments)
    .flatMap((assignment) => {
      const name = assignment.childForFieldName('name');
      return name === null ? [] : [{ path: [name.text], line: startLine(assignment) }];
    });
}

export const dotenv = settingsModule({
  name: 'dotenv',
  linguist: ['Dotenv'],
  endings: ['.env'],
  grammar: bashWasm,
  keys: (file) => dotenvKeys(syntaxTree(file)),
});
