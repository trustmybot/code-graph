//! Installing a language's tool (CODE_GRAPH.md, "Where a language's tool comes from"). An install
//! is made by `tools install` or by a build, checked, and never part of a read:
//! - the pinned release is downloaded and checked against the digest code-graph carries; a failed
//!   check installs nothing;
//! - it is unpacked into a folder of its own in the tools folder and moved into place whole, so two
//!   installs at once each leave a whole copy, and a cut-short one leaves none;
//! - a setting turns installs off; code-graph installs a tool, never a language.
//!
//! The engine names no language: each tool's facts are its language module's, and the download is
//! the caller's (`fetch`), so this crate holds no network client.
use base64::Engine;
use flate2::read::MultiGzDecoder;
use serde::Serialize;
use sha2::{Digest, Sha256, Sha512};
use std::io::{ErrorKind, Read};

use crate::contract::{
    CopySearch, LanguageTool, ReleaseArchive, ReleaseAsset, ToolCopy, ToolRelease,
};
use crate::copy::{
    TOOL_PATHS_FILE, asset_for, copy_name, find_copy, installs_off, machine_kind, program_name,
    record_install, tool_folder,
};
use crate::kit::{CopyPlaces, file_name, join, normalize_as, resolve_as, tools_folder};
use crate::lsp::{HERE, PathStyle};
use crate::tar::tar_entries;
use crate::zip::zip_entries;

/// The machines a release may name an asset for, as Node names them: `<os>-<arch>`.
pub const PLATFORMS: [&str; 6] = [
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "linux-arm64",
    "win32-x64",
    "win32-arm64",
];

/// What a download gave: the server's answer, or why there was none.
pub enum Fetched {
    Response { status: u16, body: Vec<u8> },
    Failed(String),
}

/// Where the installed program is, or why nothing was installed.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum InstallResult {
    Installed(String),
    Failed(String),
}

/// The mode of the installed program and of the tool's folder: run and read by anyone.
#[cfg(unix)]
const PROGRAM_MODE: u32 = 0o755;

/// The digest code-graph carries for an asset and the download's, in the asset's form: sha256 in
/// hex, sha512 in base64.
fn digest_of(bytes: &[u8], asset: &ReleaseAsset) -> (String, String) {
    if let Some(carried) = &asset.sha512 {
        let actual = base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes));
        return (carried.clone(), actual);
    }
    let actual: String = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    (asset.sha256.clone().unwrap_or_default(), actual)
}

/// Where a file of the release is written, below the tool's folder; None for a path that would leave
/// it. On Windows that is any path with a drive or a part of dots alone, which it reads as `..`.
fn place_inside(style: PathStyle, folder: &str, relative: &str) -> Option<String> {
    let file = resolve_as(style, folder, relative);
    let is_dots = |part: &str| part.len() > 1 && part.chars().all(|c| c == '.' || c == ' ');
    let leaves = style == PathStyle::Windows
        && (relative.contains(':') || relative.split(['/', '\\']).any(is_dots));
    let below = file.strip_prefix(&normalize_as(style, folder))?;
    (!leaves && below.starts_with(|c| style.separates(c))).then_some(file)
}

/// Writes one file of the release under the tool's folder; a path that would leave it is refused.
fn write_inside(folder: &str, relative: &str, data: &[u8]) -> Result<(), String> {
    let Some(file) = place_inside(HERE, folder, relative) else {
        return Err(format!(
            "the release names {relative}, outside the tool's folder"
        ));
    };
    let parent = std::path::Path::new(&file)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_default();
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    std::fs::write(&file, data).map_err(|e| e.to_string())
}

fn gunzip(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    MultiGzDecoder::new(bytes)
        .read_to_end(&mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// Unpacks the release into the tool's folder: the program to `bin/`, and what the release lays out
/// beside it; or a library's package.
fn unpack(
    bytes: &[u8],
    archive: &ReleaseArchive,
    folder: &str,
    name: &str,
    program: &str,
) -> Result<(), String> {
    let (from, to) = match archive {
        ReleaseArchive::Gzip => {
            return write_inside(folder, &join(&["bin", &file_name(name)]), &gunzip(bytes)?);
        }
        ReleaseArchive::Zip { from, to } | ReleaseArchive::Tgz { from, to } => (from, to),
    };
    let entries: Vec<(String, bool, Vec<u8>)> = match archive {
        ReleaseArchive::Zip { .. } => zip_entries(bytes, program)?
            .into_iter()
            .map(|e| {
                let data = if e.directory || !e.name.starts_with(from.as_str()) {
                    Vec::new()
                } else {
                    e.read()?
                };
                Ok((e.name, e.directory, data))
            })
            .collect::<Result<_, String>>()?,
        _ => tar_entries(&gunzip(bytes)?)?
            .into_iter()
            .map(|e| (e.name, e.directory, e.data))
            .collect(),
    };
    for (entry, directory, data) in entries {
        if directory || !entry.starts_with(from.as_str()) {
            continue;
        }
        write_inside(folder, &format!("{to}{}", &entry[from.len()..]), &data)?;
    }
    Ok(())
}

/// The files the installed copy must hold, from its folder.
fn must_hold(copy: &ToolCopy) -> Vec<String> {
    match copy {
        ToolCopy::Library(l) => l.holds.clone(),
        ToolCopy::Program(p) => vec![join(&["bin", &file_name(&p.program)])],
    }
}

/// Whether a rename failed because its target is a folder already there.
fn taken(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::DirectoryNotEmpty | ErrorKind::AlreadyExists | ErrorKind::PermissionDenied
    ) || error.raw_os_error() == Some(66)
}

/// Moves the unpacked folder into the tool's place. A copy already there is moved aside first and
/// removed after; when another install puts its copy in between, that copy stays.
fn put_in_place(staged: &str, folder: &str) -> Result<(), String> {
    match std::fs::rename(staged, folder) {
        Ok(()) => return Ok(()),
        Err(error) if !taken(&error) => return Err(error.to_string()),
        Err(_) => {}
    }
    let aside = format!("{staged}.old");
    if let Err(error) = std::fs::rename(folder, &aside)
        && error.kind() != ErrorKind::NotFound
    {
        return Err(error.to_string());
    }
    let moved = std::fs::rename(staged, folder);
    let _ = std::fs::remove_dir_all(&aside);
    match moved {
        Err(error) if !taken(&error) => Err(error.to_string()),
        _ => Ok(()),
    }
}

/// A new, empty folder named `prefix` and six characters, as Node's `mkdtempSync`.
fn make_temp_folder(prefix: &str) -> Result<String, String> {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
        ^ (u64::from(std::process::id()) << 32);
    for _ in 0..100 {
        let mut suffix = String::new();
        for _ in 0..6 {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            suffix.push(CHARS[(seed >> 33) as usize % CHARS.len()] as char);
        }
        let folder = format!("{prefix}{suffix}");
        match std::fs::create_dir(&folder) {
            Ok(()) => return Ok(folder),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(format!("no new folder could be made at {prefix}"))
}

#[cfg(unix)]
fn set_mode(path: &str, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn set_mode(_path: &str, _mode: u32) -> Result<(), String> {
    Ok(())
}

#[cfg(not(unix))]
const PROGRAM_MODE: u32 = 0o755;

/// Installs the pinned release of a tool into code-graph's tools folder, checked against its digest;
/// a failure installs nothing. `platform` is the machine's kind when not this one's; `release` the
/// release to install when not the one the tool pins; `fetch` downloads an address.
pub fn install_tool(
    copy: &ToolCopy,
    places: &CopyPlaces,
    platform: Option<&str>,
    release: Option<&ToolRelease>,
    fetch: &dyn Fn(&str) -> Fetched,
) -> InstallResult {
    let program = program_name(places);
    if let ToolCopy::Program(p) = copy
        && !p.program_installs
    {
        return InstallResult::Failed(format!(
            "{} is the user's own: {program} installs a tool, never a language",
            p.what
        ));
    }
    let state_dir = &places.state_dir;
    if installs_off(state_dir) {
        return InstallResult::Failed(format!(
            "installs are off in {}; nothing is installed",
            join(&[state_dir, TOOL_PATHS_FILE])
        ));
    }
    let release = release.or(copy.release());
    let kind = platform.map(str::to_string).unwrap_or_else(machine_kind);
    let Some(asset) = asset_for(release, &kind) else {
        return InstallResult::Failed(format!(
            "{program} has no release of {} for {kind}; nothing is installed",
            copy.what()
        ));
    };
    let bytes = match fetch(&asset.url) {
        Fetched::Response { status, body } if (200..300).contains(&status) => body,
        Fetched::Response { status, .. } => {
            return InstallResult::Failed(format!(
                "{} answered {status}; nothing is installed",
                asset.url
            ));
        }
        Fetched::Failed(message) => {
            return InstallResult::Failed(format!(
                "{} could not be downloaded ({message}); nothing is installed",
                asset.url
            ));
        }
    };
    let (carried, actual) = digest_of(&bytes, asset);
    if actual != carried {
        return InstallResult::Failed(format!(
            "checksum mismatch for {}: {program} carries {carried}, the download is {actual}; nothing is installed",
            asset.url
        ));
    }
    let name = copy_name(copy);
    let folder = tool_folder(state_dir, name);
    let failed = |message: String| {
        InstallResult::Failed(format!(
            "{} could not be installed ({message}); nothing is installed",
            asset.url
        ))
    };
    if let Err(error) = std::fs::create_dir_all(tools_folder(state_dir)) {
        return failed(error.to_string());
    }
    let staged = match make_temp_folder(&join(&[
        &tools_folder(state_dir),
        &format!(".install-{name}-"),
    ])) {
        Ok(staged) => staged,
        Err(message) => return failed(message),
    };
    let outcome = (|| -> Result<Option<String>, String> {
        set_mode(&staged, PROGRAM_MODE)?;
        unpack(&bytes, &asset.archive, &staged, name, program)?;
        let lacking: Vec<String> = must_hold(copy)
            .into_iter()
            .filter(|file| !std::path::Path::new(&join(&[&staged, file])).exists())
            .collect();
        if !lacking.is_empty() {
            return Ok(Some(format!(
                "{} holds no {}; nothing is installed",
                asset.url,
                lacking.join(", ")
            )));
        }
        if let ToolCopy::Program(p) = copy {
            set_mode(
                &join(&[&staged, "bin", &file_name(&p.program)]),
                PROGRAM_MODE,
            )?;
        }
        put_in_place(&staged, &folder)?;
        Ok(None)
    })();
    let _ = std::fs::remove_dir_all(&staged);
    match outcome {
        Err(message) => failed(message),
        Ok(Some(lacking)) => InstallResult::Failed(lacking),
        Ok(None) => InstallResult::Installed(match copy {
            ToolCopy::Program(p) => join(&[&folder, "bin", &file_name(&p.program)]),
            ToolCopy::Library(_) => folder,
        }),
    }
}

/// A tool the languages given miss that code-graph may install: its name, the languages that use
/// it, and why it is missing.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Offer {
    pub tool: String,
    pub languages: Vec<String>,
    pub why: String,
}

/// A language's note of `<program> tools install`: why its tool is missing, with the one fix, and
/// that name-based resolution makes its edges, as a line of `<program> tools` says.
fn language_note(language: &str, missing: &str) -> String {
    format!("{language}: {missing}; name-based resolution makes its edges")
}

/// The tools the languages given miss: each tool code-graph installs that the find order finds no
/// copy of, once for all the languages that share it; and, for a language whose own command is
/// missing or a tool with no release for this machine, a note. `tool_of` gives a language's tool. It
/// downloads and installs nothing.
pub fn missing_tools(
    languages: &[String],
    tool_of: &dyn Fn(&str) -> Option<&'static dyn LanguageTool>,
    places: &CopyPlaces,
) -> (Vec<Offer>, Vec<String>) {
    let mut offers: Vec<(String, Offer)> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut notes = Vec::new();
    for language in languages {
        let Some(tool) = tool_of(language) else {
            continue;
        };
        let name = copy_name(tool.copy()).to_string();
        if let Some((_, offered)) = offers.iter_mut().find(|(named, _)| *named == name) {
            offered.languages.push(language.clone());
            continue;
        }
        if seen.contains(&name) {
            continue;
        }
        seen.push(name.clone());
        let CopySearch::Missing { missing } = find_copy(tool.copy(), places) else {
            continue;
        };
        // The copy search's text already names the one fix; the note adds what falls back.
        match tool.copy() {
            copy if matches!(copy, ToolCopy::Program(p) if !p.program_installs)
                || asset_for(copy.release(), &machine_kind()).is_none() =>
            {
                notes.push(language_note(language, &missing))
            }
            _ => offers.push((
                name,
                Offer {
                    tool: tool.name().to_string(),
                    languages: vec![language.clone()],
                    why: missing,
                },
            )),
        }
    }
    (offers.into_iter().map(|(_, offer)| offer).collect(), notes)
}

/// What a build's install of one missing tool did: the tool, its languages, and where it went or
/// why nothing was installed.
#[derive(Clone, Debug, PartialEq)]
pub struct BuildInstall {
    pub offer: Offer,
    pub result: InstallResult,
}

/// A build's install, before it resolves: each tool the languages given miss that code-graph
/// installs, from its pinned release, as `tools install` installs it. Nothing when the setting
/// turns installs off; a language's own command is never installed, and a copy the find order
/// finds, the user's first, is kept. A failure is kept for the tool's note, which then says why the
/// build fell back to name-based resolution and names `tools install`.
pub fn install_missing(
    languages: &[String],
    tool_of: &dyn Fn(&str) -> Option<&'static dyn LanguageTool>,
    places: &CopyPlaces,
    fetch: &dyn Fn(&str) -> Fetched,
) -> Vec<BuildInstall> {
    if installs_off(&places.state_dir) {
        return Vec::new();
    }
    let (offers, _) = missing_tools(languages, tool_of, places);
    offers
        .into_iter()
        .filter_map(|offer| {
            let tool = offer
                .languages
                .first()
                .and_then(|language| tool_of(language))
                .filter(|tool| tool.name() == offer.tool)?;
            let result = install_tool(tool.copy(), places, None, None, fetch);
            let failed = match &result {
                InstallResult::Failed(reason) => Some(reason.as_str()),
                InstallResult::Installed(_) => None,
            };
            record_install(&places.state_dir, copy_name(tool.copy()), failed);
            Some(BuildInstall { offer, result })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{BuiltWith, FoundCopy, LibraryCopy, Opened};
    use crate::go::GO_TYPE_CHECKER;
    use crate::typescript::TYPESCRIPT_COMPILER;
    use flate2::{Compression, write::GzEncoder};
    use std::cell::RefCell;
    use std::io::Write;
    use std::path::Path;

    /// A folder of its own under the system's temp folder, removed when dropped.
    struct Scratch(String);
    impl Scratch {
        fn new(name: &str) -> Self {
            let folder = std::env::temp_dir().join(format!(
                "code-graph-install-{name}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = std::fs::remove_dir_all(&folder);
            std::fs::create_dir_all(&folder).unwrap();
            Scratch(folder.to_string_lossy().into_owned())
        }
        fn places(&self) -> CopyPlaces {
            CopyPlaces {
                search_path: join(&[&self.0, "empty-path"]),
                state_dir: join(&[&self.0, "state"]),
                program: None,
                home: None,
            }
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A gzipped ustar archive of the files given.
    fn tgz(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = Vec::new();
        for (name, data) in files {
            let mut header = vec![0u8; 512];
            header[..name.len()].copy_from_slice(name.as_bytes());
            header[124..135].copy_from_slice(format!("{:011o}", data.len()).as_bytes());
            header[156] = b'0';
            header[257..262].copy_from_slice(b"ustar");
            tar.extend(header);
            tar.extend(*data);
            tar.resize(tar.len().div_ceil(512) * 512, 0);
        }
        tar.extend(vec![0u8; 1024]);
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&tar).unwrap();
        gz.finish().unwrap()
    }

    const FAKE_URL: &str = "https://example.invalid/fakelib-1.0.0.tgz";

    /// A library tool whose pinned release is `bytes`, as the TypeScript compiler's is npm's tarball.
    struct FakeLibrary(ToolCopy);
    impl LanguageTool for FakeLibrary {
        fn name(&self) -> &str {
            "the fake library"
        }
        fn copy(&self) -> &ToolCopy {
            &self.0
        }
        fn open(&self, _: &Path, _: &FoundCopy, _: &CopyPlaces) -> Opened {
            Opened::Unavailable("a test tool runs nothing".into())
        }
        fn built_with(&self, _: &Path, _: &[String], _: &FoundCopy, _: &CopyPlaces) -> BuiltWith {
            BuiltWith {
                packages: String::new(),
            }
        }
    }

    fn fake_library(bytes: &[u8]) -> &'static dyn LanguageTool {
        let sha512 = base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes));
        Box::leak(Box::new(FakeLibrary(ToolCopy::Library(LibraryCopy {
            library: "fakelib".into(),
            what: "the fake library".into(),
            holds: vec!["lib/fake.js".into()],
            release: ToolRelease {
                version: "1.0.0".into(),
                page: "https://example.invalid/fakelib".into(),
                assets: Default::default(),
                every_machine: Some(ReleaseAsset {
                    url: FAKE_URL.into(),
                    archive: ReleaseArchive::Tgz {
                        from: "package/".into(),
                        to: String::new(),
                    },
                    sha256: None,
                    sha512: Some(sha512),
                }),
            },
        }))))
    }

    fn release_bytes() -> Vec<u8> {
        tgz(&[
            ("package/package.json", br#"{"version":"1.0.0"}"#),
            ("package/lib/fake.js", b"module.exports = {};\n"),
        ])
    }

    fn languages(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn a_release_is_written_below_the_tools_folder() {
        let (windows, folder) = (PathStyle::Windows, r"C:\s\tools\.t-1");
        let program = Some(r"C:\s\tools\.t-1\bin\t.exe");
        for relative in ["bin/t.exe", r"bin\t.exe", "./bin//t.exe"] {
            let file = place_inside(windows, folder, relative);
            assert_eq!(file.as_deref(), program, "{relative}");
        }
        for relative in [
            "",
            "../t",
            r"..\t",
            r"bin\../..\t",
            "bin/../t",
            r"bin\.. \..\t",
            r"..\.t-12\t",
            "/t",
            r"\t",
            r"C:\t",
            "D:t",
            r"\\server\share\t",
        ] {
            assert_eq!(place_inside(windows, folder, relative), None, "{relative}");
        }
        let posix = |relative| place_inside(PathStyle::Posix, "/s/t", relative);
        assert_eq!(posix("bin/t").as_deref(), Some("/s/t/bin/t"));
        for relative in ["", "../u", "bin/../../u", "/u", "../t2/u"] {
            assert_eq!(posix(relative), None, "{relative}");
        }
    }

    #[test]
    fn a_build_install_puts_the_missing_tool_in_the_tools_folder_and_the_find_order_finds_it() {
        let scratch = Scratch::new("installs");
        let places = scratch.places();
        let bytes = release_bytes();
        let tool = fake_library(&bytes);
        let asked = RefCell::new(Vec::new());
        let fetch = |url: &str| {
            asked.borrow_mut().push(url.to_string());
            Fetched::Response {
                status: 200,
                body: bytes.clone(),
            }
        };
        let done = install_missing(
            &languages(&["typescript", "tsx"]),
            &|_| Some(tool),
            &places,
            &fetch,
        );
        assert_eq!(asked.borrow().as_slice(), [FAKE_URL]);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].offer.languages, ["typescript", "tsx"]);
        let folder = tool_folder(&places.state_dir, "fakelib");
        assert_eq!(done[0].result, InstallResult::Installed(folder.clone()));
        assert!(Path::new(&join(&[&folder, "lib", "fake.js"])).exists());
        assert!(matches!(
            find_copy(tool.copy(), &places),
            CopySearch::Found(FoundCopy { path, .. }) if path == folder
        ));
        // Found now: a second build installs nothing.
        assert!(
            install_missing(
                &languages(&["typescript"]),
                &|_| Some(tool),
                &places,
                &fetch
            )
            .is_empty()
        );
        assert_eq!(asked.borrow().len(), 1);
    }

    #[test]
    fn a_build_installs_the_pinned_typescript_compiler_and_a_failed_download_names_why_and_tools_install()
     {
        let scratch = Scratch::new("offline");
        let places = scratch.places();
        let asked = RefCell::new(Vec::new());
        let fetch = |url: &str| {
            asked.borrow_mut().push(url.to_string());
            Fetched::Failed("offline".into())
        };
        let compiler: &'static dyn LanguageTool = &*TYPESCRIPT_COMPILER;
        let done = install_missing(
            &languages(&["typescript", "javascript"]),
            &|_| Some(compiler),
            &places,
            &fetch,
        );
        assert_eq!(
            asked.borrow().as_slice(),
            ["https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz"]
        );
        assert!(matches!(&done[0].result, InstallResult::Failed(why) if why.contains("offline")));
        assert!(!Path::new(&tool_folder(&places.state_dir, "typescript")).exists());
        let CopySearch::Missing { missing } = find_copy(compiler.copy(), &places) else {
            panic!("nothing was installed");
        };
        assert!(
            missing.contains("the build's install failed: "),
            "{missing}"
        );
        assert!(missing.contains("(offline)"), "{missing}");
        assert!(
            missing.ends_with("`code-graph tools install` installs it"),
            "{missing}"
        );
    }

    #[test]
    fn a_download_that_fails_its_checksum_installs_nothing_and_the_note_says_so() {
        let scratch = Scratch::new("checksum");
        let places = scratch.places();
        let tool = fake_library(&release_bytes());
        let fetch = |_: &str| Fetched::Response {
            status: 200,
            body: b"not the release".to_vec(),
        };
        let done = install_missing(
            &languages(&["typescript"]),
            &|_| Some(tool),
            &places,
            &fetch,
        );
        assert!(
            matches!(&done[0].result, InstallResult::Failed(why) if why.starts_with("checksum mismatch"))
        );
        assert!(!Path::new(&tool_folder(&places.state_dir, "fakelib")).exists());
        let CopySearch::Missing { missing } = find_copy(tool.copy(), &places) else {
            panic!("nothing was installed");
        };
        assert!(missing.contains("checksum mismatch"), "{missing}");
        assert!(missing.contains("`code-graph tools install`"), "{missing}");
    }

    #[test]
    fn with_installs_off_a_build_downloads_nothing_and_the_note_names_tools_install() {
        let scratch = Scratch::new("off");
        let places = scratch.places();
        std::fs::create_dir_all(&places.state_dir).unwrap();
        std::fs::write(
            join(&[&places.state_dir, TOOL_PATHS_FILE]),
            r#"{"install":false}"#,
        )
        .unwrap();
        let compiler: &'static dyn LanguageTool = &*TYPESCRIPT_COMPILER;
        let fetch = |url: &str| -> Fetched { panic!("installs are off, yet {url} was fetched") };
        assert!(
            install_missing(
                &languages(&["typescript"]),
                &|_| Some(compiler),
                &places,
                &fetch
            )
            .is_empty()
        );
        assert!(!Path::new(&tools_folder(&places.state_dir)).exists());
        let CopySearch::Missing { missing } = find_copy(compiler.copy(), &places) else {
            panic!("nothing was installed");
        };
        assert!(missing.contains("installs are off in"), "{missing}");
        assert!(missing.contains("`code-graph tools install`"), "{missing}");
    }

    #[test]
    fn a_build_install_never_installs_a_language() {
        let scratch = Scratch::new("language");
        let places = scratch.places();
        let go: &'static dyn LanguageTool = &*GO_TYPE_CHECKER;
        let fetch = |url: &str| -> Fetched { panic!("a language was fetched from {url}") };
        assert!(install_missing(&languages(&["go"]), &|_| Some(go), &places, &fetch).is_empty());
        assert!(!Path::new(&tools_folder(&places.state_dir)).exists());
    }

    /// A program tool code-graph installs, whose copy reports its version on standard output.
    #[cfg(unix)]
    struct FakeProgram(ToolCopy);
    #[cfg(unix)]
    impl LanguageTool for FakeProgram {
        fn name(&self) -> &str {
            "the fake program"
        }
        fn copy(&self) -> &ToolCopy {
            &self.0
        }
        fn open(&self, _: &Path, _: &FoundCopy, _: &CopyPlaces) -> Opened {
            Opened::Unavailable("a test tool runs nothing".into())
        }
        fn built_with(&self, _: &Path, _: &[String], _: &FoundCopy, _: &CopyPlaces) -> BuiltWith {
            BuiltWith {
                packages: String::new(),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_build_install_keeps_the_users_own_copy() {
        use crate::contract::ProgramCopy;
        use std::os::unix::fs::PermissionsExt;
        let scratch = Scratch::new("user");
        let mut places = scratch.places();
        let bin = join(&[&scratch.0, "bin"]);
        std::fs::create_dir_all(&bin).unwrap();
        let program = join(&[&bin, "fakeprog"]);
        std::fs::write(&program, "#!/bin/sh\necho 1.0.0\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        places.search_path = bin;
        let tool: &'static dyn LanguageTool =
            Box::leak(Box::new(FakeProgram(ToolCopy::Program(ProgramCopy {
                program: "fakeprog".into(),
                what: "the fake program".into(),
                version_args: vec!["--version".into()],
                env: Vec::new(),
                report: Box::new(|out| out.stdout.trim().to_string()),
                lowest: "1.0.0".into(),
                supported: Box::new(|_| true),
                user_places: None,
                program_installs: true,
                release: Some(ToolRelease {
                    version: "1.0.0".into(),
                    page: String::new(),
                    assets: Default::default(),
                    every_machine: Some(ReleaseAsset {
                        url: FAKE_URL.into(),
                        archive: ReleaseArchive::Gzip,
                        sha256: Some(String::new()),
                        sha512: None,
                    }),
                }),
            }))));
        let fetch = |url: &str| -> Fetched { panic!("the user's copy was passed over for {url}") };
        assert!(
            install_missing(&languages(&["fake"]), &|_| Some(tool), &places, &fetch).is_empty()
        );
    }
}
