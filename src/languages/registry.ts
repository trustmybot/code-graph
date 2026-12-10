// Every language the code graph reads (trustmybot/tmb#157). Adding one is a folder under
// languages/ and one line here. Each is built into the compiled code-graph; none is downloaded.
import { type Attributes, extensionsOf, linguist } from '../linguist/index.ts';
import type { LanguageModule } from './contract.ts';
import { bash } from './bash/index.ts';
import { c } from './c/index.ts';
import { cpp } from './cpp/index.ts';
import { go } from './go/index.ts';
import { java } from './java/index.ts';
import { perl } from './perl/index.ts';
import { python } from './python/index.ts';
import { rust } from './rust/index.ts';
import { dotenv, ini, json, toml, yaml } from './settings/index.ts';
import { sql } from './sql/index.ts';
import { javascript, tsx, typescript } from './typescript/index.ts';

export const LANGUAGES: LanguageModule[] = [
  typescript,
  tsx,
  javascript,
  perl,
  bash,
  python,
  sql,
  go,
  java,
  c,
  cpp,
  rust,
  dotenv,
  ini,
  json,
  yaml,
  toml,
];

/** The language module named `name`, or null. */
export function languageNamed(name: string): LanguageModule | null {
  return LANGUAGES.find((l) => l.name === name) ?? null;
}

/** The module that reads a language of Linguist's list, by Linguist's name, or null. */
export function languageOfLinguist(name: string): LanguageModule | null {
  return LANGUAGES.find((l) => l.linguist.includes(name)) ?? null;
}

/** The module that names a path's ending as its own, by its longest ending one names, or null. */
export function endingOwner(relPath: string): LanguageModule | null {
  for (const ending of extensionsOf(relPath.split(/[\\/]/).pop() ?? '')) {
    const owner = LANGUAGES.find((l) => l.endings.includes(ending));
    if (owner !== undefined) return owner;
  }
  return null;
}

/** The module that reads a file Linguist names `name`: its language's, or the one whose dialect it is when the file's ending is that module's own. */
export function moduleReading(relPath: string, name: string): LanguageModule | null {
  const own = languageOfLinguist(name);
  if (own !== null) return own;
  const owner = endingOwner(relPath);
  return owner?.dialects?.includes(name) === true ? owner : null;
}

/**
 * A file's languages by GitHub Linguist's list and rules (trustmybot/tmb#154): the language a
 * `.gitattributes` file names for it, else what its name, its first line and the heuristics for its
 * extension leave. `text` is asked for only when the name does not decide; null answers by the name
 * alone.
 */
export function fileLanguages(relPath: string, text: (() => string) | null, attributes: Attributes = {}): string[] {
  const named = attributes['linguist-language'];
  const override = typeof named === 'string' ? linguist().byAliasName(named) : null;
  if (override !== null) return [override];
  return linguist().detect(relPath, text).languages;
}

// The module whose language a file is in, by moduleOfLanguages' rule (extract.ts), before declarationsOnly.
export function readingModule(relPath: string, languages: readonly string[]): LanguageModule | null {
  if (languages.length === 1) return moduleReading(relPath, languages[0]!);
  const owner = endingOwner(relPath);
  return owner !== null && languages.some((name) => moduleReading(relPath, name) === owner) ? owner : null;
}
