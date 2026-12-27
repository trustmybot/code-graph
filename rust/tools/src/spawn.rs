//! How every tool is started, and why one could not be.
//!
//! A tool starts in a folder this module is given or finds, never in the caller's: programs read
//! settings from the folder they start in, and the caller's is usually the repo being indexed. With
//! no folder of its own to work in, such as a scratch copy, a program starts in the folder that
//! holds it. A relative path is read against the caller's folder first, so it names the same file.
//! Nor does a tool get the variable by which the caller's environment would choose its settings file:
//! the rest of the environment its call began with (environment.rs) is all it gets.
//!
//! A failed start is told in the words of the runtime the TypeScript half runs on: Bun's message for
//! a failed `spawn` or `spawnSync`, which names the system's error code, its description and the
//! program. Every adapter words a failed start with this one helper, so both halves give the same
//! reason.
//!
//! A program written a moment ago may be refused for a moment ([`once_written`]); every start waits
//! that moment out.
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use crate::environment::ProcessEnv;
use crate::kit::{PATH_DELIMITER, SEP, on_path};
use crate::lsp::{HERE, PathStyle};

/// The variable that names one settings file for Pyrefly to read instead of all those beside the
/// code. The repo's own files decide, whoever runs the command. No other tool reads it, so it is
/// removed from every start, here where all starts pass.
const PYREFLY_CONFIG_VARIABLE: &str = "PYREFLY_CONFIG";

/// How long a start waits for a program still open for writing.
const WRITTEN_WITHIN: Duration = Duration::from_secs(1);

/// The longest wait between two tries of such a start.
const LONGEST_PAUSE: Duration = Duration::from_millis(50);

/// What `start` gives, tried again for at most [`WRITTEN_WITHIN`] while the system refuses it
/// because the program's file is open for writing (ETXTBSY, on Linux); then that refusal. Whoever
/// wrote the file may have closed it: a process another thread began in the meantime holds a copy
/// of the open file until it runs its own program. Any other error is given at once.
pub(crate) fn once_written<T>(mut start: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let began = Instant::now();
    let mut pause = Duration::from_millis(1);
    loop {
        match start() {
            Err(error)
                if error.kind() == ErrorKind::ExecutableFileBusy
                    && began.elapsed() < WRITTEN_WITHIN =>
            {
                std::thread::sleep(pause);
                pause = (pause * 2).min(LONGEST_PAUSE);
            }
            done => return done,
        }
    }
}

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

/// The file a start of `program` runs, absolute: a bare name is the first of that name on the
/// search path, and stays bare when there is none.
pub(crate) fn program_file(program: &str, search_path: &str) -> String {
    if program.contains(std::path::is_separator) {
        return absolute(program);
    }
    let folders: Vec<String> = search_path
        .split(PATH_DELIMITER)
        .map(str::to_string)
        .collect();
    on_path(program, &folders).map_or_else(|| program.to_string(), |file| absolute(&file))
}

/// The file a start of `program` runs, found on `env`'s search path when it is a bare name.
pub fn program_path(env: &ProcessEnv, program: &str) -> String {
    program_file(program, env.search_path())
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

/// A command that runs `program` with the environment `env`, on whose PATH it is found, in
/// `folder`, or in the program's own.
pub fn command_on(env: &ProcessEnv, program: &str, folder: Option<&Path>) -> Command {
    let mut command = env.command(program);
    let own = || folder_of(&command.get_program().to_string_lossy());
    let folder = folder.map_or_else(own, Path::to_path_buf);
    command.current_dir(folder);
    command.env_remove(PYREFLY_CONFIG_VARIABLE);
    set_search_path(&mut command, env.search_path());
    command
}

/// A command that runs `program` with the environment `env` in `folder`.
pub fn command_in(env: &ProcessEnv, program: &str, folder: &Path) -> Command {
    command_on(env, program, Some(folder))
}

/// A command that runs `program` with the environment `env` in the folder that holds it.
pub fn command_in_own_folder(env: &ProcessEnv, program: &str) -> Command {
    command_on(env, program, None)
}

/// The code and description Bun gives a failed start, by the error's kind and the system's number.
/// Each system numbers its errors its own way, so a number is read only as `system` means it.
fn code_of(
    system: PathStyle,
    program: &str,
    kind: ErrorKind,
    number: Option<i32>,
) -> Option<(&'static str, &'static str)> {
    let missing = ("ENOENT", "no such file or directory");
    let refused = ("EACCES", "permission denied");
    let no_memory = ("ENOMEM", "not enough memory");
    match system {
        PathStyle::Posix => match number? {
            2 => Some(missing),
            7 => Some(("E2BIG", "argument list too long")),
            8 => Some(("ENOEXEC", "unknown error")),
            12 => Some(no_memory),
            13 => Some(refused),
            20 => Some(("ENOTDIR", "not a directory")),
            26 => Some(("ETXTBSY", "text file is busy")),
            _ => None,
        },
        PathStyle::Windows => match kind {
            // ERROR_DIRECTORY, a working folder that is not there, is NotADirectory.
            ErrorKind::NotFound | ErrorKind::NotADirectory => Some(missing),
            ErrorKind::PermissionDenied => Some(refused),
            ErrorKind::OutOfMemory => Some(no_memory),
            // Rust itself, with no number, refuses a path that ends in a separator: it names a folder.
            ErrorKind::InvalidInput
                if number.is_none() && program.ends_with(|c| system.separates(c)) =>
            {
                Some(refused)
            }
            _ => None,
        },
    }
}

/// Bun's message for a program that could not be started: a bare name not on the PATH is
/// "Executable not found in $PATH"; any other failure names the code, its description and the
/// program, as `posix_spawn` reports it. An error with no such code is told in the system's words.
pub fn spawn_failure(program: &str, error: &std::io::Error) -> String {
    worded(HERE, program, error.kind(), error.raw_os_error()).unwrap_or_else(|| error.to_string())
}

/// [`spawn_failure`] for an error of this kind and number on `system`; nothing without a code.
fn worded(
    system: PathStyle,
    program: &str,
    kind: ErrorKind,
    number: Option<i32>,
) -> Option<String> {
    let code = code_of(system, program, kind, number);
    let missing = kind == ErrorKind::NotFound || code.is_some_and(|(code, _)| code == "ENOENT");
    if missing && !program.contains(|c| system.separates(c)) {
        return Some(format!("Executable not found in $PATH: \"{program}\""));
    }
    let (code, description) = code?;
    Some(format!("{code}: {description}, posix_spawn '{program}'"))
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
    fn a_failed_start_is_worded_alike_by_each_systems_own_errors() {
        use ErrorKind::*;
        use PathStyle::{Posix, Windows};
        let missing = "ENOENT: no such file or directory";
        let refused = "EACCES: permission denied";
        let no_memory = "ENOMEM: not enough memory";
        // The numbers are WinError.h's and errno.h's.
        for (system, program, kind, number, words) in [
            (Posix, "/gone/tool", NotFound, Some(2), missing),
            (Windows, r"C:\gone\tool", NotFound, Some(2), missing),
            (Windows, r"C:\gone\tool", NotFound, Some(3), missing),
            (Windows, "/gone/tool", NotFound, Some(3), missing),
            (Windows, r"C:\gone\tool", NotADirectory, Some(267), missing),
            (Posix, "/a/folder/", PermissionDenied, Some(13), refused),
            (Windows, r"C:\a\folder", PermissionDenied, Some(5), refused),
            (Windows, r"C:\a\folder\", InvalidInput, None, refused),
            (Posix, "/bin/tool", OutOfMemory, Some(12), no_memory),
            (Windows, r"C:\bin\tool", OutOfMemory, Some(8), no_memory),
        ] {
            let expected = format!("{words}, posix_spawn '{program}'");
            assert_eq!(worded(system, program, kind, number), Some(expected));
            if let Some(number) = number.filter(|_| system == HERE) {
                assert_eq!(std::io::Error::from_raw_os_error(number).kind(), kind);
            }
        }
        let not_found = Some("Executable not found in $PATH: \"tool\"".to_string());
        assert_eq!(worded(Posix, "tool", NotFound, Some(2)), not_found);
        assert_eq!(worded(Windows, "tool", NotFound, None), not_found);
        // A number of one system says nothing on the other, and other bad input is not a folder.
        for (system, program, kind, number) in [
            (Posix, "/bin/tool", Other, Some(267)),
            (Windows, r"C:\bin\tool", Other, Some(26)),
            (Windows, r"C:\bin\tool", InvalidInput, None),
            (Windows, r"C:\a\folder\", InvalidInput, Some(87)),
        ] {
            assert_eq!(worded(system, program, kind, number), None);
        }
    }

    // Unix only: `/bin/tool` has no drive, and Windows separates a search path's folders with `;`.
    #[cfg(unix)]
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

    // Unix only: it looks for `/bin/sh`.
    #[cfg(unix)]
    #[test]
    fn a_bare_name_is_found_on_the_search_path_and_starts_in_its_own_folder() {
        assert_eq!(program_file("sh", "/nowhere:/bin"), "/bin/sh");
        assert_eq!(program_file("no-such-program", "/bin"), "no-such-program");
        assert_eq!(folder_of("/bin/sh"), Path::new("/bin"));
        assert_eq!(folder_of("no-such-program"), Path::new("/"));
        let env = ProcessEnv::from([("PATH".to_string(), "/bin".to_string())]);
        let command = command_on(&env, "sh", None);
        assert_eq!(command.get_program(), "/bin/sh");
        assert_eq!(command.get_current_dir(), Some(Path::new("/bin")));
        let command = command_on(&env, "sh", Some(Path::new("/usr")));
        assert_eq!(command.get_current_dir(), Some(Path::new("/usr")));
    }

    #[test]
    fn every_way_to_start_a_tool_removes_the_variable_that_names_pyreflys_settings_file() {
        let folder = Path::new("/usr");
        let env = ProcessEnv::from([
            (PYREFLY_CONFIG_VARIABLE.to_string(), "/a.toml".to_string()),
            ("OTHER".to_string(), "1".to_string()),
        ]);
        for command in [
            command_on(&env, "sh", None),
            command_in(&env, "sh", folder),
            command_in_own_folder(&env, "sh"),
        ] {
            let given: Vec<_> = command.get_envs().collect();
            assert_eq!(given, [("OTHER".as_ref(), Some("1".as_ref()))]);
        }
    }

    #[test]
    fn a_start_in_its_own_folder_that_fails_is_worded_alike() {
        let words = |program: &str| {
            let error = command_in_own_folder(&ProcessEnv::now(), program)
                .output()
                .expect_err("the program does not start");
            spawn_failure(program, &error)
        };
        for program in ["/nowhere/at/all", "code-graph-no-such-program"] {
            assert_eq!(words(program), failure(program));
        }
    }

    /// The system's refusal of a program open for writing.
    #[cfg(unix)]
    fn busy() -> std::io::Error {
        std::io::Error::from_raw_os_error(libc::ETXTBSY)
    }

    #[cfg(unix)]
    #[test]
    fn a_start_refused_while_its_program_is_written_is_tried_again_until_it_starts() {
        let mut tries = 0;
        let started = once_written(|| {
            tries += 1;
            if tries < 4 {
                Err(busy())
            } else {
                Ok("started")
            }
        });
        assert_eq!((started.unwrap(), tries), ("started", 4));
    }

    #[cfg(unix)]
    #[test]
    fn a_program_written_past_the_bound_is_refused_by_that_cause() {
        let began = Instant::now();
        let error = once_written(|| Err::<(), _>(busy())).unwrap_err();
        assert!(began.elapsed() >= WRITTEN_WITHIN);
        for program in ["/bin/tool", "tool"] {
            assert_eq!(
                spawn_failure(program, &error),
                format!("ETXTBSY: text file is busy, posix_spawn '{program}'")
            );
        }
    }

    #[test]
    fn a_start_that_fails_for_another_reason_is_not_tried_again() {
        for kind in [ErrorKind::NotFound, ErrorKind::PermissionDenied] {
            let mut tries = 0;
            let error = once_written(|| {
                tries += 1;
                Err::<(), _>(std::io::Error::from(kind))
            });
            assert_eq!((error.unwrap_err().kind(), tries), (kind, 1));
        }
    }

    /// The condition itself: the file is held open for writing while it is started. Only a system
    /// that refuses such a start, as Linux does, can show it; macOS allows it.
    #[cfg(unix)]
    #[test]
    fn a_program_held_open_for_writing_starts_once_it_is_closed() {
        use crate::running::output_of;
        let tool = recorder::Recorder::new("held-open", "echo ran");
        let hold = || {
            let mut open = std::fs::OpenOptions::new();
            open.append(true).open(&tool.program).unwrap()
        };
        let start = || {
            output_of(&mut command_in_own_folder(
                &ProcessEnv::now(),
                &tool.program,
            ))
        };
        let held = hold();
        let Err(error) = start() else {
            eprintln!("skipped: this system starts a program that is open for writing");
            return;
        };
        assert_eq!(
            spawn_failure(&tool.program, &error),
            format!("ETXTBSY: text file is busy, posix_spawn '{}'", tool.program)
        );
        drop(held);
        let held = hold();
        let closes = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(held);
        });
        assert_eq!(start().unwrap().stdout, b"ran\n");
        closes.join().unwrap();
        tool.assert_started_in_own_folder(1);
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
