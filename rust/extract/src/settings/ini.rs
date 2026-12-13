//! INI files (Linguist's "INI"), as src/languages/settings/ini.ts reads them through the shared INI
//! reader: each section is a key, each key in it `section.key`, and a key before any section is a
//! key at the file's top. A head that does not close, or names nothing, is no section, and the keys
//! under it are none either.
use super::ini_reader::read_ini;
use super::keys::SettingKey;

pub fn keys(src: &str) -> Vec<SettingKey> {
    let ini = read_ini(src);
    let named = |name: &Option<String>| {
        name.as_deref()
            .filter(|name| !name.is_empty())
            .map(str::to_string)
    };
    let sections = ini.sections.iter().filter_map(|section| {
        named(&section.name).map(|name| SettingKey {
            path: vec![name],
            line: section.line,
        })
    });
    let keys = ini
        .keys
        .iter()
        .filter(|key| !key.key.is_empty())
        .filter_map(|key| {
            let path = match key.section {
                None => vec![key.key.clone()],
                Some(section) => vec![named(&ini.sections[section].name)?, key.key.clone()],
            };
            Some(SettingKey {
                path,
                line: key.line,
            })
        });
    sections.chain(keys).collect()
}
