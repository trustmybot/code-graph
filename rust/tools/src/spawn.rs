//! Why a program could not be started, in the words of the runtime the TypeScript half runs on:
//! Bun's message for a failed `spawn` or `spawnSync`, which names the system's error code, its
//! description and the program. Every adapter words a failed start with this one helper, so both
//! halves give the same reason.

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

#[cfg(test)]
mod tests {
    use super::spawn_failure;
    use std::process::Command;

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
    fn a_folder_is_not_permitted() {
        let folder = std::env::temp_dir();
        let folder = folder.to_string_lossy();
        assert_eq!(
            failure(&folder),
            format!("EACCES: permission denied, posix_spawn '{folder}'")
        );
    }
}
