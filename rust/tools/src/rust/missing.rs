//! The note for a Cargo workspace that Cargo cannot load, as when its dependencies are not on this
//! computer. rust-analyzer asks `cargo metadata` for the packages of the platform it runs on; with
//! one of them missing the command fails, and rust-analyzer goes on with no dependency at all, those
//! on disk included.
//!
//! Cargo.lock names the packages of every platform and not which platform needs which, so a crate
//! that is not on disk is no fault by itself: `cargo build` never downloads one that only another
//! platform needs. Cargo is asked, offline, whether it has all this platform needs, and there is a
//! note only when it has not. Its error says whether a crate is what it lacks.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use super::vendored::Vendored;
use super::{
    CrateFolders, Env, GIT_PLACE, capped, cargo_home, command, git_packages, in_folder,
    registry_crates, toolchain_program,
};
use crate::lsp::HERE;
use crate::running::output_of;

/// The most dependencies the note names.
const NAMED: usize = 3;

/// The note for the workspace in the repo's folder `root`, whose Cargo.lock reads `lock`, None when
/// the commit has none: how many of its registry crates and git packages are not on disk, or what
/// else Cargo says is wrong, and what to do. None when Cargo has all that this platform needs, or
/// cannot be run while each package is on disk, in Cargo's home or in a folder of `vendored`. Cargo
/// is asked in `copy`, the scratch copy of the repo.
pub fn missing_note(
    lock: Option<&str>,
    root: &str,
    env: &Env,
    vendored: &Vendored,
    copy: &Path,
) -> Option<String> {
    let error = match ask_cargo(env, &copy.join(root)) {
        Asked::Complete => return None,
        Asked::Fails(error) => Some(error),
        Asked::DoesNotRun => None,
    };
    let folder = if root == "." {
        "the repo's top folder"
    } else {
        root
    };
    let why = error.as_deref().map(|error| cause(error, copy));
    let why = why.as_deref().unwrap_or_default();
    if error.as_deref().is_some_and(|error| !lacks_crate(error)) {
        return Some(format!(
            "`cargo metadata` fails in {folder} ({why}); calls into the workspace's dependencies stay unresolved"
        ));
    }
    if let (Some(outside), Some(_)) = (vendored.outside.first(), &error) {
        return Some(format!(
            "Cargo's settings take the dependencies of {} from {outside}, outside the repo, where code-graph does not read them; calls into the workspace's dependencies stay unresolved",
            in_folder(root, "Cargo.toml"),
        ));
    }
    let step = match &error {
        Some(error) if error.contains("directory source") || !vendored.absent.is_empty() => {
            "cargo vendor"
        }
        _ => "cargo fetch",
    };
    let locks: Vec<String> = lock.iter().map(|lock| lock.to_string()).collect();
    let mut packages = registry_crates(&locks);
    packages.extend(git_packages(&locks));
    let held = CrateFolders::of(&cargo_home(env));
    let in_repo = vendored.packages();
    let missing: Vec<&str> = packages
        .iter()
        .filter(|package| !held.hold(package) && !in_repo.contains(shown(package)))
        .map(|package| shown(package))
        .collect();
    if missing.is_empty() {
        error?;
        return Some(format!(
            "Cargo lacks a crate that {} needs ({why}){}; calls into the workspace's dependencies stay unresolved: run `{step}` in {folder}, then index again",
            in_folder(root, "Cargo.toml"),
            if lock.is_none() {
                ", and the commit has no Cargo.lock"
            } else {
                ""
            },
        ));
    }
    let named = &missing[..missing.len().min(NAMED)];
    let more = missing.len() - named.len();
    Some(format!(
        "{} of {} dependencies {} names, for all platforms together, {} not {} ({}{}); calls into them, and into the workspace's other dependencies, stay unresolved: run `{step}` in {folder}, then index again",
        missing.len(),
        packages.len(),
        in_folder(root, "Cargo.lock"),
        if missing.len() == 1 { "is" } else { "are" },
        if step == "cargo vendor" {
            "vendored"
        } else {
            "downloaded"
        },
        named.join(", "),
        if more > 0 {
            format!(" and {more} more")
        } else {
            String::new()
        },
    ))
}

/// A package among the places the tool read, as the note names it: `<name>-<version>`.
fn shown(package: &str) -> &str {
    let package = package.strip_prefix(GIT_PLACE).unwrap_or(package);
    package.split('#').next().unwrap_or(package)
}

/// What Cargo says of a workspace's packages.
enum Asked {
    /// It has every package this platform needs.
    Complete,
    /// `cargo metadata` fails, with this error.
    Fails(String),
    /// Cargo or rustc cannot be run.
    DoesNotRun,
}

/// Asks Cargo, offline, whether it has every package this platform needs. It builds nothing and
/// runs no build script.
fn ask_cargo(env: &Env, scratch_root: &Path) -> Asked {
    let run = |program: &str, args: &[&str]| {
        let plain = [("CARGO_TERM_COLOR", "never")];
        output_of(command(program, env, &plain, Some(scratch_root)).args(args)).ok()
    };
    let rustc = run(&toolchain_program(env, "rustc"), &["-vV"]).filter(|out| out.status.success());
    let report = rustc.map(|out| String::from_utf8_lossy(&out.stdout).into_owned());
    let host = report.iter().flat_map(|report| report.lines());
    let Some(host) = host.into_iter().find_map(|l| l.strip_prefix("host: ")) else {
        return Asked::DoesNotRun;
    };
    let args = [
        "metadata",
        "--offline",
        "--format-version",
        "1",
        "--filter-platform",
        host.trim(),
    ];
    match run(&toolchain_program(env, "cargo"), &args) {
        Some(out) if out.status.success() => Asked::Complete,
        Some(out) => {
            let error = String::from_utf8_lossy(&out.stderr).into_owned();
            match error.lines().any(|line| line.starts_with(ERROR)) {
                true => Asked::Fails(error),
                false => Asked::DoesNotRun,
            }
        }
        None => Asked::DoesNotRun,
    }
}

/// What Cargo starts an error with.
const ERROR: &str = "error: ";

/// Whether Cargo's error is that it has not all the crates: it then says that it is offline.
fn lacks_crate(error: &str) -> bool {
    static OFFLINE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"--offline\b|\boffline mode\b").expect("a valid pattern"));
    OFFLINE.is_match(error)
}

/// The first line of Cargo's error, with the last cause it names. A path in the scratch copy is
/// written as the repo's.
fn cause(error: &str, copy: &Path) -> String {
    let copy = copy.to_string_lossy();
    let error = HERE.without_root(error, &format!("{copy}/."));
    let error = HERE.without_root(&error, &copy).replace(&*copy, ".");
    let first = error.lines().find_map(|line| line.strip_prefix(ERROR));
    let last = error.rsplit_once("Caused by:\n").map(|(_, cause)| cause);
    let last = last.and_then(|cause| cause.lines().map(str::trim).find(|line| !line.is_empty()));
    let lines: Vec<&str> = first.into_iter().chain(last).collect();
    capped(lines.join(": "))
}
