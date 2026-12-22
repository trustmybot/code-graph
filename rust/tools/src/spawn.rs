//! How every tool is started, and why one could not be.
//!
//! A tool starts in a folder this module is given or finds, never in the caller's: programs read
//! settings from the folder they start in, and the caller's is usually the repo being indexed. With
//! no folder of its own to work in, such as a scratch copy, a program starts in the folder that
//! holds it. A relative path is read against the caller's folder first, so it names the same file.
//! Nor does a tool get the variable by which the caller's environment would choose its settings file.
//!
//! A failed start is told in the words of the runtime the TypeScript half runs on: Bun's message for
//! a failed `spawn` or `spawnSync`, which names the system's error code, its description and the
//! program. Every adapter words a failed start with this one helper, so both halves give the same
//! reason.
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::kit::{PATH_DELIMITER, SEP, on_path};

/// The variable that names one settings file for Pyrefly to read instead of all those beside the
/// code. The repo's own files decide, whoever runs the command. No other tool reads it, so it is
/// removed from every start, here where all starts pass.
const PYREFLY_CONFIG_VARIABLE: &str = "PYREFLY_CONFIG";

/// A path made absolute against the caller's working folder.
pub fn absolute(path: &str) -> String {
    std::path::absolute(path)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string())
}

/// A search path with each relative folder made absolute, for a program that starts elsewhere.
fn absolute_search_path(search_path: &str) -> String {
    search_path
        .split(PATH_DELIMITER)
        .map(|folder| {
            if folder.is_empty() {
                String::new()
            } else {
                absolute(folder)
            }
        })
        .collect::<Vec<_>>()
        .join(&PATH_DELIMITER.to_string())
}

/// The process's search path.
fn process_search_path() -> String {
    std::env::var_os("PATH")
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The file a start of `program` runs, absolute: a bare name is the first of that name on the
/// search path, and stays bare when there is none.
fn program_file(program: &str, search_path: &str) -> String {
    if program.contains(std::path::is_separator) {
        return absolute(program);
    }
    let folders: Vec<String> = search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    on_path(program, &folders).map_or_else(|| program.to_string(), |file| absolute(&file))
}

/// The file a start of `program` runs, found on the process's search path when it is a bare name.
pub fn program_path(program: &str) -> String {
    program_file(program, &process_search_path())
}

/// The folder that holds a file named by its absolute path; the root for a bare name.
pub fn folder_of(file: &str) -> PathBuf {
    match Path::new(file).parent() {
        Some(folder) if !folder.as_os_str().is_empty() => folder.to_path_buf(),
        _ => PathBuf::from(SEP),
    }
}

/// Gives a command the search path, its relative folders read against the caller's folder; a
/// search path with none is left as the command has it.
pub fn set_search_path(command: &mut Command, search_path: &str) {
    let absolute = absolute_search_path(search_path);
    if absolute != search_path {
        command.env("PATH", absolute);
    }
}

/// A command that runs `program`, found on `search_path`, in `folder`, or in the program's own.
pub fn command_on(program: &str, search_path: &str, folder: Option<&Path>) -> Command {
    let file = program_file(program, search_path);
    let mut command = Command::new(&file);
    command.current_dir(folder.map_or_else(|| folder_of(&file), Path::to_path_buf));
    command.env_remove(PYREFLY_CONFIG_VARIABLE);
    set_search_path(&mut command, search_path);
    command
}

/// A command that runs `program` in `folder`.
pub fn command_in(program: &str, folder: &Path) -> Command {
    command_on(program, &process_search_path(), Some(folder))
}

/// A command that runs `program` in the folder that holds it.
pub fn command_in_own_folder(program: &str) -> Command {
    command_on(program, &process_search_path(), None)
}

/// The code and description Bun gives a system error at a start, by its number.
fn code_of(error: &std::io::Error) -> Option<(&'static str, &'static str)> {
    match error.raw_os_error()? {
        2 => Some(("ENOENT", "no such file or directory")),
        7 => Some(("E2BIG", "argument list too long")),
        8 => Some(("ENOEXEC", "unknown error")),
        12 => Some(("ENOMEM", "not enough memory")),
        13 => Some(("EACCES", "permission denied")),
        20 => Some(("ENOTDIR", "not a directory")),
        _ => None,
    }
}

/// Bun's message for a program that could not be started: a bare name not on the PATH is
/// "Executable not found in $PATH"; any other failure names the code, its description and the
/// program, as `posix_spawn` reports it.
pub fn spawn_failure(program: &str, error: &std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound && !program.contains('/') {
        return format!("Executable not found in $PATH: \"{program}\"");
    }
    match code_of(error) {
        Some((code, description)) => format!("{code}: {description}, posix_spawn '{program}'"),
        None => error.to_string(),
    }
}

/// Programs that stand in for a tool and record the folder each start of them runs in.
#[cfg(all(test, unix))]
pub(crate) mod recorder {
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    /// A stand-in for a tool, in a folder of its own that is removed with it.
    pub(crate) struct Recorder {
        folder: PathBuf,
        pub(crate) program: String,
    }

    impl Recorder {
        /// A stand-in named `name` that records the folder it starts in, then runs `body` in `sh`.
        pub(crate) fn new(name: &str, body: &str) -> Recorder {
            let folder = std::env::temp_dir()
                .join(format!("code-graph-folder-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&folder);
            std::fs::create_dir_all(&folder).unwrap();
            let folder = folder.canonicalize().unwrap();
            let file = folder.join(name);
            let record = folder.join("started-in");
            let script = format!("#!/bin/sh\npwd -P >> '{}'\n{body}\n", record.display());
            std::fs::write(&file, script).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            let program = file.to_string_lossy().into_owned();
            Recorder { folder, program }
        }

        /// Asserts the stand-in was started `times`, each time in the folder that holds it.
        pub(crate) fn assert_started_in_own_folder(&self, times: usize) {
            let record = std::fs::read_to_string(self.folder.join("started-in")).unwrap();
            let folders: Vec<&Path> = record.lines().map(Path::new).collect();
            assert_eq!(folders, vec![self.folder.as_path(); times]);
        }
    }

    impl Drop for Recorder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failure(program: &str) -> String {
        let error = Command::new(program)
            .output()
            .expect_err("the program does not start");
        spawn_failure(program, &error)
    }

    #[test]
    fn a_missing_path_and_a_missing_name_are_worded_as_bun_words_them() {
        assert_eq!(
            failure("/nowhere/at/all"),
            "ENOENT: no such file or directory, posix_spawn '/nowhere/at/all'"
        );
        assert_eq!(
            failure("code-graph-no-such-program"),
            "Executable not found in $PATH: \"code-graph-no-such-program\""
        );
    }

    #[test]
    fn a_relative_program_and_search_path_are_read_against_the_callers_folder() {
        let here = std::env::current_dir().unwrap();
        let at = |rel: &str| here.join(rel).to_string_lossy().into_owned();
        assert_eq!(program_file("bin/tool", ""), at("bin/tool"));
        assert_eq!(program_file("/bin/tool", ""), "/bin/tool");
        assert_eq!(
            absolute_search_path("bin:/usr/bin::sub/bin"),
            format!("{}:/usr/bin::{}", at("bin"), at("sub/bin"))
        );
    }

    #[test]
    fn a_bare_name_is_found_on_the_search_path_and_starts_in_its_own_folder() {
        assert_eq!(program_file("sh", "/nowhere:/bin"), "/bin/sh");
        assert_eq!(program_file("no-such-program", "/bin"), "no-such-program");
        assert_eq!(folder_of("/bin/sh"), Path::new("/bin"));
        assert_eq!(folder_of("no-such-program"), Path::new("/"));
        let command = command_on("sh", "/bin", None);
        assert_eq!(command.get_program(), "/bin/sh");
        assert_eq!(command.get_current_dir(), Some(Path::new("/bin")));
        let command = command_on("sh", "/bin", Some(Path::new("/usr")));
        assert_eq!(command.get_current_dir(), Some(Path::new("/usr")));
    }

    #[test]
    fn every_way_to_start_a_tool_removes_the_variable_that_names_pyreflys_settings_file() {
        let folder = Path::new("/usr");
        for command in [
            command_on("sh", "/bin", None),
            command_in("sh", folder),
            command_in_own_folder("sh"),
        ] {
            let removed = command
                .get_envs()
                .any(|(name, value)| name == PYREFLY_CONFIG_VARIABLE && value.is_none());
            assert!(removed, "{command:?}");
        }
    }

    #[test]
    fn a_start_in_its_own_folder_that_fails_is_worded_alike() {
        let words = |program: &str| {
            let error = command_in_own_folder(program)
                .output()
                .expect_err("the program does not start");
            spawn_failure(program, &error)
        };
        for program in ["/nowhere/at/all", "code-graph-no-such-program"] {
            assert_eq!(words(program), failure(program));
        }
    }

    #[test]
    fn a_folder_is_not_permitted() {
        let folder = std::env::temp_dir();
        let folder = folder.to_string_lossy();
        assert_eq!(
            failure(&folder),
            format!("EACCES: permission denied, posix_spawn '{folder}'")
        );
    }
}
