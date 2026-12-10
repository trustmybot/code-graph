// INI files (Linguist's "INI"), read by the shared INI reader: each section is a key, each key in
// it is `section.key`, and a key before any section is a key at the file's top. A head that does
// not close, or names nothing, is no section, and the keys under it are none either.
import { readIni } from './ini-reader.ts';
import { type SettingKey, settingsModule } from './keys.ts';

function iniKeys(text: string): SettingKey[] {
  const ini = readIni(text);
  const named = (name: string | null): name is string => name !== null && name !== '';
  const sections = ini.sections.flatMap((s) => (named(s.name) ? [{ path: [s.name], line: s.line }] : []));
  const keys = ini.keys.flatMap((k) => {
    if (k.key === '') return [];
    if (k.section === null) return [{ path: [k.key], line: k.line }];
    return named(k.section.name) ? [{ path: [k.section.name, k.key], line: k.line }] : [];
  });
  return [...sections, ...keys];
}

export const ini = settingsModule({
  name: 'ini',
  linguist: ['INI'],
  // `.cfg` is HAProxy's too, and Linguist's rules leave a `setup.cfg` both: the INI module reads it.
  endings: ['.ini', '.cfg'],
  keys: (file) => iniKeys(file.src),
});
