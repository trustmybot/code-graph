//! The build's choice of files through the Rust build (docs/RUST_MIGRATION.md, "Step 2: the build,
//! by name"), and the Linguist lookups it rests on, for the parity tests to set beside the
//! TypeScript's. Each answer is JSON text in the key order of the TypeScript one.
use code_graph_build::languages::{LANGUAGES, file_languages};
use code_graph_linguist::{Attributes, GitAttributes, Linguist, LinguistTexts, linguist};
use code_graph_tools::ProcessEnv;
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;
use serde::Serialize;

fn failure(message: String) -> Error {
    Error::new(Status::GenericFailure, message)
}

fn json<T: Serialize + ?Sized>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| failure(e.to_string()))
}

/// The files of `reference` (HEAD when absent) in the repository at `repo`, as the build chooses
/// them: `{ commit, files: [{ path, size, languages, module, reason, vendored, generated, leftOut }] }`.
#[napi(js_name = "fileChoice")]
pub fn file_choice(repo: String, reference: Option<String>) -> Result<String> {
    let choice = code_graph_build::file_choice(&ProcessEnv::now(), &repo, reference.as_deref())
        .map_err(failure)?;
    json(&choice)
}

/// The language modules, by the fields that choose their files, in LANGUAGES' order.
#[napi(js_name = "languageModules")]
pub fn language_modules() -> Result<String> {
    json(&LANGUAGES[..])
}

/// Linguist's language list, in its order, each as `LinguistLanguage`.
#[napi(js_name = "linguistLanguages")]
pub fn linguist_languages() -> Result<String> {
    json(linguist().map_err(failure)?.languages())
}

/// `fileLanguages(path, text, attributes)` for each `[path, text]` of `files` (a null text answers
/// by the name alone), with the attributes the `[path, text]` `.gitattributes` files give each path.
#[napi(js_name = "fileLanguages")]
pub fn languages_of_files(
    files: Vec<(String, Option<String>)>,
    gitattributes: Vec<(String, String)>,
) -> Result<String> {
    let table = linguist().map_err(failure)?;
    let attributes = GitAttributes::new(&gitattributes).map_err(failure)?;
    let answers: Vec<Vec<String>> = files
        .iter()
        .map(|(path, text)| {
            let attrs: Attributes = attributes.of(path);
            match text {
                Some(text) => {
                    let mut ask = || text.clone();
                    file_languages(table, path, Some(&mut ask), &attrs)
                }
                None => file_languages(table, path, None, &attrs),
            }
        })
        .collect();
    json(&answers)
}

/// The Linguist attributes the `[path, text]` `.gitattributes` files give each of `paths`.
#[napi(js_name = "linguistAttributes")]
pub fn linguist_attributes(
    gitattributes: Vec<(String, String)>,
    paths: Vec<String>,
) -> Result<String> {
    let attributes = GitAttributes::new(&gitattributes).map_err(failure)?;
    let answers: Vec<Attributes> = paths.iter().map(|p| attributes.of(p)).collect();
    json(&answers)
}

/// `new Linguist(texts).detect(path, () => text)` for each of `texts`, with Linguist's data files
/// given as text: an error's message when they cannot be read.
#[napi(js_name = "detectWith")]
pub fn detect_with(
    languages: String,
    heuristics: String,
    generic: String,
    path: String,
    texts: Vec<String>,
) -> Result<String> {
    let table = Linguist::new(&LinguistTexts {
        languages: &languages,
        heuristics: &heuristics,
        generic: &generic,
    })
    .map_err(failure)?;
    let answers: Vec<Vec<String>> = texts
        .iter()
        .map(|text| {
            let mut ask = || text.clone();
            table.detect(&path, Some(&mut ask))
        })
        .collect();
    json(&answers)
}
