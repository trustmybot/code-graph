//! The environment a call runs in: a copy of the process's, taken once as the call starts and
//! handed down, so every program the call starts gets that copy and every variable it reads comes
//! from it.
//!
//! On Node, JavaScript changes the C environment at once, whichever thread reads it: a program
//! started from a pool thread while a variable is added or removed may fail to start, or start
//! with another environment than the call's other programs. So nothing below a call's start reads
//! the process's own environment, and a program is started by [`ProcessEnv::command`] or the
//! functions of spawn.rs, which build on it.
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use crate::kit::variable;
use crate::lsp::{HERE, PathStyle};
use crate::spawn::program_file;

/// A copy of an environment; cloning it copies no variable.
#[derive(Clone, PartialEq)]
pub struct ProcessEnv(Arc<Held>);

#[derive(PartialEq)]
struct Held {
    /// Each variable as the system has it, for the programs started.
    all: Vec<(OsString, OsString)>,
    /// The same as text, a character that is no Unicode replaced, as JavaScript reads them.
    named: HashMap<String, String>,
    home: Option<PathBuf>,
    temp: PathBuf,
}

impl ProcessEnv {
    /// The process's environment now. On Node, only its JavaScript thread may call this while
    /// JavaScript runs.
    pub fn now() -> ProcessEnv {
        ProcessEnv::of(std::env::vars_os().collect())
    }

    fn of(all: Vec<(OsString, OsString)>) -> ProcessEnv {
        let text = |value: &OsString| value.to_string_lossy().into_owned();
        let named: HashMap<String, String> = all.iter().map(|(k, v)| (text(k), text(v))).collect();
        let of_user = if HERE == PathStyle::Windows {
            "USERPROFILE"
        } else {
            "HOME"
        };
        let home = variable(HERE, &named, of_user).filter(|home| !home.is_empty());
        ProcessEnv(Arc::new(Held {
            home: home.map(PathBuf::from).or_else(std::env::home_dir),
            temp: std::env::temp_dir(),
            named,
            all,
        }))
    }

    /// The variable `name`, in any case on Windows; None when it is not set.
    pub fn get(&self, name: &str) -> Option<&str> {
        variable(HERE, &self.0.named, name).map(String::as_str)
    }

    /// The variables as text.
    pub(crate) fn named(&self) -> &HashMap<String, String> {
        &self.0.named
    }

    /// The folders programs are searched in; empty when PATH is not set.
    pub fn search_path(&self) -> &str {
        self.get("PATH").unwrap_or_default()
    }

    /// The user's home folder: the one the environment names, else the system's record of the user.
    pub fn home_dir(&self) -> Option<&Path> {
        self.0.home.as_deref()
    }

    /// The folder for temporary files, as it was when the copy was taken.
    pub fn temp_dir(&self) -> &Path {
        &self.0.temp
    }

    /// A command that runs `program`, found on this environment's PATH, with this environment and
    /// nothing of the process's.
    pub fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program_file(program, self.search_path()));
        command
            .env_clear()
            .envs(self.0.all.iter().map(|(name, value)| (name, value)));
        command
    }
}

/// The process's environment now, so the places read from a call's input hold the environment of
/// the call's start.
impl Default for ProcessEnv {
    fn default() -> Self {
        ProcessEnv::now()
    }
}

/// The number of variables alone: their values may be secrets.
impl std::fmt::Debug for ProcessEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ProcessEnv({} variables)", self.0.all.len())
    }
}

/// An environment of the variables given alone.
impl From<HashMap<String, String>> for ProcessEnv {
    fn from(variables: HashMap<String, String>) -> Self {
        let os = |(name, value): (String, String)| (name.into(), value.into());
        ProcessEnv::of(variables.into_iter().map(os).collect())
    }
}

impl<const N: usize> From<[(String, String); N]> for ProcessEnv {
    fn from(variables: [(String, String); N]) -> Self {
        HashMap::from(variables).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> ProcessEnv {
        let pairs = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string()));
        pairs.collect::<HashMap<_, _>>().into()
    }

    #[test]
    fn a_command_has_the_copys_variables_and_none_of_the_processs() {
        let command = env(&[("ONE", "1")]).command("/bin/tool");
        let given: Vec<_> = command.get_envs().collect();
        assert_eq!(given, [("ONE".as_ref(), Some("1".as_ref()))]);
    }

    // Unix only: it runs `/usr/bin/env`.
    #[cfg(unix)]
    #[test]
    fn a_program_is_found_on_the_copys_path_and_starts_with_exactly_the_copy() {
        let copy = env(&[("PATH", "/nowhere:/usr/bin"), ("ONE", "1")]);
        let out = copy.command("env").output().unwrap();
        let mut lines: Vec<_> = std::str::from_utf8(&out.stdout).unwrap().lines().collect();
        lines.sort_unstable();
        assert_eq!(lines, ["ONE=1", "PATH=/nowhere:/usr/bin"]);
    }

    #[test]
    fn the_home_folder_is_the_copys_and_a_debug_text_shows_no_value() {
        let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let copy = env(&[(name, "/of/the/copy")]);
        assert_eq!(copy.home_dir(), Some(Path::new("/of/the/copy")));
        assert_eq!(format!("{copy:?}"), "ProcessEnv(1 variables)");
    }
}
