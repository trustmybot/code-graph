//! The version `code-graph --version` prints and the MCP server reports. A release's version is not compiled in, so that one
//! build serves an rc and the stable release (docs/RELEASE.md): it is read from the platform
//! package's `package.json`, which scripts/set-version.ts sets and every install has beside the binary.
use crate::repo::PROGRAM;
use serde_json::Value;
use std::path::Path;

const PLATFORM_PACKAGE_PREFIX: &str = "@trustmybot/code-graph-";

/// The targets with a platform package, as PLATFORM_TARGETS in src/native/platform.ts lists them;
/// tests/unit/native/packaging.test.ts holds the two together.
const TARGETS: [&str; 6] = [
    "darwin-arm64",
    "darwin-x64",
    "linux-x64-gnu",
    "linux-arm64-gnu",
    "linux-x64-musl",
    "win32-x64-msvc",
];

const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The line `--version` prints: the installed release's version, or the crate's for a local build.
pub fn version_line() -> String {
    match release_version() {
        Some(version) => format!("{PROGRAM} {version}"),
        None => format!("{PROGRAM} {CRATE_VERSION} (local build)"),
    }
}

/// The version alone, as an MCP server's `version` field takes it: the one `--version` prints,
/// without a local build's mark.
pub fn version() -> String {
    release_version().unwrap_or_else(|| CRATE_VERSION.to_string())
}

/// The version of the platform package the running binary is in, symlinks to it followed; none when
/// it is in no such package.
fn release_version() -> Option<String> {
    let binary = std::env::current_exe().ok()?.canonicalize().ok()?;
    platform_version(&binary.with_file_name("package.json"))
}

fn platform_version(manifest: &Path) -> Option<String> {
    let manifest: Value = serde_json::from_slice(&std::fs::read(manifest).ok()?).ok()?;
    let target = manifest["name"]
        .as_str()?
        .strip_prefix(PLATFORM_PACKAGE_PREFIX)?;
    let version = manifest["version"].as_str()?;
    (TARGETS.contains(&target) && !version.is_empty()).then(|| version.to_string())
}
