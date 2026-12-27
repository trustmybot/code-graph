//! Where a language's tool comes from (CODE_GRAPH.md, "Where a language's tool comes from"). One
//! find order for every tool:
//! 1. a setting names the path of the tool: that copy is used, and nothing is searched;
//! 2. the user's own copy, on PATH or where the language's installer puts it, at or above the
//!    lowest version code-graph supports;
//! 3. code-graph's copy in its tools folder; a language's own command has none;
//! 4. none: the tool is missing, and why names what is missing.
//!
//! A library is only ever code-graph's copy, at code-graph's pin. Finding runs only the copy's
//! version command, and reads a library's package file: it downloads and installs nothing.
use std::collections::HashMap;
use std::sync::Mutex;

use crate::contract::{
    CopySearch, FoundCopy, LibraryCopy, ProgramCopy, ReleaseAsset, ToolCopy, ToolRelease,
    VersionOutput,
};
use crate::environment::ProcessEnv;
use crate::kit::{
    self, CopyPlaces, PATH_DELIMITER, PROGRAM_NAME, file_name, join, on_path, runnable,
    tools_folder,
};
use crate::running::output_of;
use crate::spawn::{command_in_own_folder, spawn_failure};

/// The machine's tool settings, a file in the state folder the user edits.
pub const TOOL_PATHS_FILE: &str = "tools.json";

/// The file of a package that names it and its version.
const PACKAGE_FILE: &str = "package.json";

/// code-graph's own folder for one tool, in its tools folder.
pub fn tool_folder(state_dir: &str, name: &str) -> String {
    join(&[&tools_folder(state_dir), name])
}

/// The name a tool's folder in the tools folder takes: its program's, or its package's.
pub fn copy_name(tool: &ToolCopy) -> &str {
    match tool {
        ToolCopy::Program(p) => &p.program,
        ToolCopy::Library(l) => &l.library,
    }
}

/// The asset of a release for a machine: its own, else the one for every machine.
pub fn asset_for<'a>(release: Option<&'a ToolRelease>, kind: &str) -> Option<&'a ReleaseAsset> {
    let release = release?;
    release.assets.get(kind).or(release.every_machine.as_ref())
}

/// The machine's tool settings as written; a missing or unreadable file sets nothing.
fn tool_settings(state_dir: &str) -> serde_json::Map<String, serde_json::Value> {
    std::fs::read_to_string(join(&[state_dir, TOOL_PATHS_FILE]))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| match value {
            serde_json::Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

/// The paths the setting names, by program; a missing or unreadable setting names none.
pub fn tool_paths(state_dir: &str) -> HashMap<String, String> {
    let Some(serde_json::Value::Object(paths)) = tool_settings(state_dir).remove("paths") else {
        return HashMap::new();
    };
    paths
        .into_iter()
        .filter_map(|(program, value)| match value {
            serde_json::Value::String(path) if !path.trim().is_empty() => Some((program, path)),
            _ => None,
        })
        .collect()
}

/// Whether the setting turns installs off, for a machine that may not download programs.
pub fn installs_off(state_dir: &str) -> bool {
    tool_settings(state_dir).get("install") == Some(&serde_json::Value::Bool(false))
}

/// The running machine as a release names its assets: `<os>-<arch>`, as Node names them.
pub fn machine_kind() -> String {
    format!("{}-{}", kit::platform(), kit::arch())
}

/// The name of the program the places belong to, as its messages name it.
pub fn program_name(places: &CopyPlaces) -> &str {
    places.program.as_deref().unwrap_or(PROGRAM_NAME)
}

/// Why the last install a build made of a tool failed in this process, by the tool's folder: a
/// build installs a missing tool before it resolves (`install_missing`), and the note of a tool it
/// could not install says why. A later install that succeeds forgets it.
static FAILED_INSTALLS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// Records why a build's install of the tool named `name` failed, or forgets it when `failed` is None.
pub fn record_install(state_dir: &str, name: &str, failed: Option<&str>) {
    let folder = tool_folder(state_dir, name);
    let mut failures = FAILED_INSTALLS.lock().unwrap_or_else(|e| e.into_inner());
    failures.retain(|(held, _)| *held != folder);
    if let Some(reason) = failed {
        failures.push((folder, reason.to_string()));
    }
}

/// Why this process's last install of the tool named `name` failed, when it did.
fn failed_install(state_dir: &str, name: &str) -> Option<String> {
    let folder = tool_folder(state_dir, name);
    FAILED_INSTALLS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|(held, _)| *held == folder)
        .map(|(_, reason)| reason.clone())
}

/// How a tool code-graph does not have yet can come: the command that installs it, or why it cannot.
fn how_to_install(tool: &ToolCopy, places: &CopyPlaces) -> String {
    let state_dir = &places.state_dir;
    let command = format!("`{} tools install`", program_name(places));
    if installs_off(state_dir) {
        return format!(
            "installs are off in {}; {command} installs it once they are on",
            join(&[state_dir, TOOL_PATHS_FILE])
        );
    }
    if asset_for(tool.release(), &machine_kind()).is_none() {
        return format!(
            "{} has no release of it for {}",
            program_name(places),
            machine_kind()
        );
    }
    match failed_install(state_dir, copy_name(tool)) {
        Some(reason) => format!("the build's install failed: {reason}; {command} installs it"),
        None => format!("{command} installs it"),
    }
}

/// The version a package names in its package file, or None when it names none.
fn package_version(folder: &str) -> Option<String> {
    let text = std::fs::read_to_string(join(&[folder, PACKAGE_FILE])).ok()?;
    match serde_json::from_str::<serde_json::Value>(&text).ok()? {
        serde_json::Value::Object(mut map) => match map.remove("version") {
            Some(serde_json::Value::String(version)) => Some(version),
            _ => None,
        },
        _ => None,
    }
}

/// A library's copy: code-graph's, in its tools folder, at code-graph's pin and holding every file
/// it must; else missing.
fn find_library(tool: &LibraryCopy, whole: &ToolCopy, places: &CopyPlaces) -> CopySearch {
    let folder = tool_folder(&places.state_dir, &tool.library);
    let pin = &tool.release.version;
    let how = how_to_install(whole, places);
    let program = program_name(places);
    let missing = |missing: String| CopySearch::Missing { missing };
    let Some(version) = package_version(&folder) else {
        return missing(format!(
            "{} is missing: {program}'s tools folder holds no {} {pin}; {how}",
            tool.what, tool.library
        ));
    };
    if &version != pin {
        return missing(format!(
            "{} is missing: {program}'s copy at {folder} is {} {version}, and {program} uses only {pin}; {how}",
            tool.what, tool.library
        ));
    }
    let lacking: Vec<&str> = tool
        .holds
        .iter()
        .filter(|file| !std::path::Path::new(&join(&[&folder, file])).exists())
        .map(String::as_str)
        .collect();
    if !lacking.is_empty() {
        return missing(format!(
            "{} is missing: {program}'s copy at {folder} lacks {}; {how}",
            tool.what,
            lacking.join(", ")
        ));
    }
    CopySearch::Found(FoundCopy {
        whose: program.to_string(),
        path: folder,
        version,
        note: None,
    })
}

/// A copy's version, as it reports it, or why it does not run.
fn report_of(tool: &ProgramCopy, file: &str, env: &ProcessEnv) -> Result<String, String> {
    let output = output_of(
        command_in_own_folder(env, file)
            .args(&tool.version_args)
            .envs(tool.env.iter().map(|(k, v)| (k, v))),
    )
    .map_err(|error| spawn_failure(file, &error))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return Err(format!(
            "`{} {}` failed: {}",
            tool.program,
            tool.version_args.join(" "),
            stderr.trim()
        ));
    }
    Ok((tool.report)(VersionOutput {
        stdout: &stdout,
        stderr: &stderr,
    }))
}

/// Where uv's, pipx's and Cargo's installers put the user's programs: `~/.local/bin` and
/// `~/.cargo/bin` of the places' home; none without a home.
pub fn installer_places(places: &CopyPlaces) -> Vec<String> {
    places
        .home
        .iter()
        .flat_map(|home| {
            [
                join(&[home, ".local", "bin"]),
                join(&[home, ".cargo", "bin"]),
            ]
        })
        .collect()
}

/// The folders the user's own copy of a program is looked for in: PATH, then where the language's
/// installer puts it.
fn user_folders(spawned: &ProgramCopy, places: &CopyPlaces) -> Vec<String> {
    let mut folders: Vec<String> = places
        .search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    folders.extend(
        spawned
            .user_places
            .as_ref()
            .map(|user_places| user_places(places))
            .unwrap_or_default(),
    );
    folders
}

/// The user's own copy of a program, step 2 of the find order alone: its path when one is found at
/// a version code-graph supports; None when there is none, or only one that is older; an error,
/// which names it and says why, when the one there does not run. A library has no user's copy.
pub fn user_copy(tool: &ToolCopy, places: &CopyPlaces) -> Result<Option<String>, String> {
    let ToolCopy::Program(spawned) = tool else {
        return Ok(None);
    };
    let Some(mine) = on_path(&spawned.program, &user_folders(spawned, places)) else {
        return Ok(None);
    };
    match report_of(spawned, &mine, &places.env) {
        Ok(report) => Ok((spawned.supported)(&report).then_some(mine)),
        Err(fails) => Err(does_not_run(spawned, &mine, &fails)),
    }
}

/// Said of a user's copy that does not run. It is named by its command, never by `what`: it may be
/// no JDK at all, as macOS's /usr/bin/java stub is when no JDK is installed.
fn does_not_run(tool: &ProgramCopy, file: &str, fails: &str) -> String {
    format!("the `{}` at {file} does not run ({fails})", tool.program)
}

/// Finds the copy of a tool to use, in the one order above.
pub fn find_copy(tool: &ToolCopy, places: &CopyPlaces) -> CopySearch {
    let spawned = match tool {
        ToolCopy::Library(library) => return find_library(library, tool, places),
        ToolCopy::Program(spawned) => spawned,
    };
    let program = program_name(places);
    let missing = |missing: String| CopySearch::Missing { missing };
    // 1. The setting: that copy, and nothing searched.
    if let Some(named) = tool_paths(&places.state_dir).get(&spawned.program) {
        let file = kit::resolve(&kit::cwd(), named);
        // The one fix: the setting itself, as nothing else is searched while it names a copy.
        let fix = format!(
            "point `paths.{0}` in {1} at a `{0}` that runs, or remove it",
            spawned.program,
            join(&[&places.state_dir, TOOL_PATHS_FILE])
        );
        if !runnable(&file) {
            return missing(format!(
                "the setting names {file} for `{}`, which is not a program that runs; {fix}",
                spawned.program
            ));
        }
        return match report_of(spawned, &file, &places.env) {
            Err(fails) => missing(format!(
                "the setting names {file} for `{}`, which does not run ({fails}); {fix}",
                spawned.program
            )),
            Ok(report) => CopySearch::Found(FoundCopy {
                whose: "setting".to_string(),
                path: file,
                version: report,
                note: None,
            }),
        };
    }
    // 2. The user's own copy, at a version code-graph supports.
    let user_places = || {
        spawned
            .user_places
            .as_ref()
            .map(|user_places| user_places(places))
            .unwrap_or_default()
    };
    let mut older: Option<String> = None;
    if let Some(mine) = on_path(&spawned.program, &user_folders(spawned, places)) {
        let run = report_of(spawned, &mine, &places.env);
        if let Ok(report) = &run
            && (spawned.supported)(report)
        {
            return CopySearch::Found(FoundCopy {
                whose: "user".to_string(),
                path: mine,
                version: report.clone(),
                note: None,
            });
        }
        older = Some(match run {
            Ok(report) => format!(
                "the `{}` at {mine} is {report}, older than {}, the lowest {program} supports",
                spawned.program, spawned.lowest
            ),
            Err(fails) => does_not_run(spawned, &mine, &fails),
        });
    }
    // 3. The program's own copy in its tools folder; a language has none.
    if spawned.program_installs {
        let ours = join(&[
            &tool_folder(&places.state_dir, &spawned.program),
            "bin",
            &file_name(&spawned.program),
        ]);
        if runnable(&ours) {
            return match report_of(spawned, &ours, &places.env) {
                Ok(report) => CopySearch::Found(FoundCopy {
                    whose: program.to_string(),
                    path: ours,
                    version: report,
                    note: older.map(|older| format!("{older}; {program}'s copy is used")),
                }),
                Err(fails) => missing(format!(
                    "{}{program}'s copy at {ours} does not run ({fails}); {}",
                    older.map(|older| format!("{older}; ")).unwrap_or_default(),
                    how_to_install(tool, places)
                )),
            };
        }
    }
    // 4. None.
    let mut looked = vec!["PATH".to_string()];
    looked.extend(user_places());
    let looked = looked.join(" or in ");
    // The one fix: code-graph's install command for a tool it installs, and the language's
    // toolchain for a language's own command, the only programs code-graph does not install.
    let how = if spawned.program_installs {
        how_to_install(tool, places)
    } else {
        format!("install the language's toolchain, as {program} installs no language")
    };
    match older {
        None => missing(format!(
            "{} is missing: no `{}` on {looked}{}; {how}",
            spawned.what,
            spawned.program,
            if spawned.program_installs {
                format!(" or in {program}'s tools folder")
            } else {
                String::new()
            }
        )),
        Some(older) if spawned.program_installs => missing(format!(
            "{older}, and {program}'s tools folder holds no copy; {how}"
        )),
        Some(older) => missing(format!("{older}; {how}")),
    }
}
