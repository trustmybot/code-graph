// The TypeScript, TSX and JavaScript modules: one set of rules, three grammars.
import typescriptWasm from 'tree-sitter-typescript/tree-sitter-typescript.wasm' with { type: 'file' };
import tsxWasm from 'tree-sitter-typescript/tree-sitter-tsx.wasm' with { type: 'file' };
import javascriptWasm from 'tree-sitter-javascript/tree-sitter-javascript.wasm' with { type: 'file' };
import type { LanguageModule } from '../contract.ts';
import { parseRepaired } from './repair.ts';
import { extractTs } from './rules.ts';
import { typescriptCompiler } from './tool.ts';

// GitHub Linguist's test for a minified JavaScript file: its lines average more than 110
// characters. A bundle is minified whatever its name, so the name alone is not enough. Only the
// JavaScript module runs it, on every ending it reads, since bundles ship as .mjs and .cjs too:
// Linguist runs it only on the endings it names as commonly minified, and TypeScript is written by
// people and compiled, never shipped minified, so a long-lined .ts or .tsx file, such as an index
// of long re-exports, is parsed (trustmybot/tmb#717).
export function isMinifiedScript(text: string): boolean {
  const lines = text.split('\n');
  return (text.length - (lines.length - 1)) / lines.length > 110;
}

export const typescript: LanguageModule = {
  name: 'typescript',
  linguist: ['TypeScript'],
  endings: ['.ts', '.mts', '.cts'],
  grammar: typescriptWasm,
  comment: 'slash',
  parse: parseRepaired,
  extract: extractTs,
  tool: typescriptCompiler,
};

export const tsx: LanguageModule = {
  name: 'tsx',
  linguist: ['TSX'],
  endings: ['.tsx'],
  grammar: tsxWasm,
  comment: 'slash',
  parse: parseRepaired,
  extract: extractTs,
  tool: typescriptCompiler,
};

export const javascript: LanguageModule = {
  name: 'javascript',
  linguist: ['JavaScript'],
  endings: ['.js', '.mjs', '.cjs', '.jsx'],
  grammar: javascriptWasm,
  comment: 'slash',
  minified: isMinifiedScript,
  extract: extractTs,
  tool: typescriptCompiler,
};
