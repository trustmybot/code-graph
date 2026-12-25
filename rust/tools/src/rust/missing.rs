//! The note for a Cargo workspace whose dependencies are not on this computer. rust-analyzer asks
//! `cargo metadata` for the packages of the platform it runs on; with one of them missing the
//! command fails, and rust-analyzer goes on with no dependency at all, those on disk included.
//!
//! Cargo.lock names the packages of every platform and not which platform needs which, so a crate
//! that is not on disk is no fault by itself: `cargo build` never downloads one that only another
//! platform needs. Cargo is asked, offline, whether it has all this platform needs, and there is a
//! note only when it has not.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use super::{
    CrateFolders, Env, GIT_PLACE, cargo_home, command, git_packages, in_folder, registry_crates,
    toolchain_program,
};
use crate::kit::join;
use crate::running::output_of;

/// The most dependencies the note names.
const NAMED: usize = 3;

/// The note for the workspace in the repo's folder `root`, whose Cargo.lock reads `lock`: how many
/// of its registry crates and git packages are not on disk, and what to do. None when each is, in
/// Cargo's home or in a folder the project vendors them in, or when Cargo has all that this
/// platform needs. `scratch_root` is the workspace's scratch copy, where Cargo is asked.
pub fn missing_note(
    lock: &str,
    root: &str,
    env: &Env,
    repo_dir: Option<&Path>,
    scratch_root: &Path,
) -> Option<String> {
    let locks = [lock.to_string()];
    let mut packages = registry_crates(&locks);
    packages.extend(git_packages(&locks));
    let held = CrateFolders::of(&cargo_home(env));
    let mut missing: Vec<&str> = packages
        .iter()
        .map(String::as_str)
        .filter(|package| !held.hold(package))
        .collect();
    if !missing.is_empty() {
        let vendored = vendor_folders(env, repo_dir.map(|dir| dir.join(root)).as_deref());
        missing.retain(|package| !vendored.iter().any(|dir| vendors(dir, package)));
    }
    if missing.is_empty() || platform_is_complete(env, scratch_root) {
        return None;
    }
    let named: Vec<&str> = missing.iter().take(NAMED).map(|p| shown(p)).collect();
    let more = missing.len() - named.len();
    Some(format!(
        "{} of {} dependencies {} names, for all platforms together, {} not downloaded ({}{}); calls into them, and into the workspace's other dependencies, stay unresolved: run `cargo fetch` in {}, then index again",
        missing.len(),
        packages.len(),
        in_folder(root, "Cargo.lock"),
        if missing.len() == 1 { "is" } else { "are" },
        named.join(", "),
        if more > 0 {
            format!(" and {more} more")
        } else {
            String::new()
        },
        if root == "." {
            "the repo's top folder"
        } else {
            root
        },
    ))
}

/// A package among the places the tool read, as the note names it: `<name>-<version>`.
fn shown(package: &str) -> &str {
    let package = package.strip_prefix(GIT_PLACE).unwrap_or(package);
    package.split('#').next().unwrap_or(package)
}

/// Whether Cargo, offline, has every package this platform needs. It builds nothing and runs no
/// build script. False when Cargo cannot be run, or does not say.
fn platform_is_complete(env: &Env, scratch_root: &Path) -> bool {
    let run = |program: &str, args: &[&str]| {
        output_of(command(program, env, &[], Some(scratch_root)).args(args))
            .ok()
            .filter(|out| out.status.success())
    };
    let Some(rustc) = run(&toolchain_program(env, "rustc"), &["-vV"]) else {
        return false;
    };
    let report = String::from_utf8_lossy(&rustc.stdout).into_owned();
    let Some(host) = report.lines().find_map(|line| line.strip_prefix("host: ")) else {
        return false;
    };
    let args = [
        "metadata",
        "--offline",
        "--format-version",
        "1",
        "--filter-platform",
        host.trim(),
    ];
    run(&toolchain_program(env, "cargo"), &args).is_some()
}

/// The folders that Cargo's settings replace a source with (The Cargo Book, "Source Replacement"):
/// in the `.cargo` folder of the workspace's folder `root` and of each above it, and in Cargo's
/// home. They are read on disk, as Cargo reads them. A relative one is below the folder that holds
/// the settings' own folder.
fn vendor_folders(env: &Env, root: Option<&Path>) -> Vec<String> {
    /// Only a `[source]` table has the key `directory`, however the file writes its tables.
    static DIRECTORY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?m)^[^#\n]*?\bdirectory\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')"#)
            .expect("a valid pattern")
    });
    static REPLACED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^[^#\n]*\breplace-with\s*=").expect("a valid pattern"));
    let mut settings: Vec<_> = root
        .into_iter()
        .flat_map(Path::ancestors)
        .map(|dir| dir.join(".cargo"))
        .collect();
    settings.push(cargo_home(env).into());
    let mut replaced = false;
    let mut folders = Vec::new();
    for dir in settings {
        for name in ["config.toml", "config"] {
            let Ok(text) = std::fs::read_to_string(dir.join(name)) else {
                continue;
            };
            replaced |= REPLACED.is_match(&text);
            let base = dir.parent().unwrap_or(&dir);
            folders.extend(DIRECTORY.captures_iter(&text).filter_map(|found| {
                let written = found.get(1).or_else(|| found.get(2))?.as_str();
                Some(base.join(written).to_string_lossy().into_owned())
            }));
        }
    }
    if replaced { folders } else { Vec::new() }
}

/// Whether a vendor folder holds the package, in a folder `cargo vendor` names `<name>` or
/// `<name>-<version>`.
fn vendors(dir: &str, package: &str) -> bool {
    /// A crate's name has no dot, so its version starts at the last dash before the first one.
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([^.]+)-[0-9]+\.").expect("a valid pattern"));
    let package = shown(package);
    let name = NAME.captures(package).map(|found| found[1].to_string());
    [Some(package.to_string()), name]
        .into_iter()
        .flatten()
        .any(|folder| Path::new(&join(&[dir, &folder, "Cargo.toml"])).exists())
}
