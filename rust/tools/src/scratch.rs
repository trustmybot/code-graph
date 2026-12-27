//! The scratch folders language tools work in. Each is in `scratch/` in the program's own state
//! folder, open to its user alone, and is removed when its tool is done.
//!
//! Beside a scratch folder `<name>` is the file `<name>.lock`, which the run that made the folder
//! holds under a lock of the operating system for as long as it works there. A run that is killed
//! loses its lock, so the next run to make a scratch folder can tell a folder left behind from one
//! in use, and removes it. The lock file is made and locked before its folder is made, so no folder
//! is ever there without the lock that guards it.
//!
//! No language tool works in a state folder that is inside the repo being indexed, or that another
//! user can write to; `ScratchPlace::open` says why, and the build uses name-based resolution.
use crate::environment::ProcessEnv;
use crate::kit::{CopyPlaces, PROGRAM_NAME, STATE_DIR_ENV};
use crate::lsp::HERE;
use std::fs::{DirBuilder, File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// The folder of a state folder that holds the scratch folders.
pub const SCRATCH_FOLDER: &str = "scratch";

/// The end of a lock file's name, after the name of the scratch folder it guards.
const LOCK_END: &str = ".lock";

/// Where scratch folders are made: a state folder, for tools that work on one repo.
#[derive(Clone, Debug)]
pub struct ScratchPlace {
    state_dir: PathBuf,
    repo_dir: Option<PathBuf>,
    /// What a note calls the way to move the state folder; empty for a host, which sets its own.
    moved_with: String,
    env: ProcessEnv,
}

impl ScratchPlace {
    /// The place in the state folder of `places` for tools that work on the repo at `repo_dir`, or why no tool can
    /// work there. It makes a scratch folder and removes it, so a tool is not opened that could not
    /// have one.
    pub fn open(places: &CopyPlaces, repo_dir: Option<&Path>) -> Result<ScratchPlace, String> {
        let place = ScratchPlace::of(places, repo_dir)?;
        place.make()?;
        Ok(place)
    }

    /// Why no tool that works in scratch folders runs on the repo at `repo_dir`, when the state
    /// folder of `places` is inside it: then nothing of the tool's toolchain is started either. None
    /// when it is elsewhere, or no path. It makes nothing.
    pub fn inside_repo(places: &CopyPlaces, repo_dir: &Path) -> Option<String> {
        let place = ScratchPlace::of(places, Some(repo_dir)).ok()?;
        place
            .check_outside_repo(&real_of(&place.state_dir).ok()?)
            .err()
    }

    /// The environment of the places' call, for the programs run in the scratch folders.
    pub fn env(&self) -> &ProcessEnv {
        &self.env
    }

    /// The place in the state folder of `places`, not checked yet.
    fn of(places: &CopyPlaces, repo_dir: Option<&Path>) -> Result<ScratchPlace, String> {
        let state_dir = &places.state_dir;
        if state_dir.is_empty() {
            return Err("no state folder is set to make a scratch folder in".to_string());
        }
        let state_dir = std::path::absolute(state_dir)
            .map_err(|error| format!("the state folder {state_dir} has no path: {error}"))?;
        Ok(ScratchPlace {
            state_dir,
            repo_dir: repo_dir.map(Path::to_path_buf),
            moved_with: match places.program.as_deref() {
                None | Some(PROGRAM_NAME) => format!(" with {STATE_DIR_ENV}"),
                Some(_) => String::new(),
            },
            env: places.env.clone(),
        })
    }

    /// The folder scratch folders are made in for `places`, as its state folder is named and by its
    /// real path; none when no state folder is set. It makes nothing.
    pub fn bases(places: &CopyPlaces) -> Vec<PathBuf> {
        let Ok(place) = ScratchPlace::of(places, None) else {
            return Vec::new();
        };
        let mut bases = vec![place.state_dir.join(SCRATCH_FOLDER)];
        if let Ok(state) = real_of(&place.state_dir) {
            bases.push(state.join(SCRATCH_FOLDER));
        }
        bases
    }

    /// A new, empty scratch folder. Those that ended runs left behind are removed first.
    pub fn make(&self) -> Result<Scratch, String> {
        let base = self.base()?;
        clear_left_behind(&base);
        new_scratch(&base).map_err(|error| {
            format!(
                "no scratch folder can be made in {}: {error}",
                base.display()
            )
        })
    }

    /// The folder scratch folders are made in: real, checked, and there.
    fn base(&self) -> Result<PathBuf, String> {
        let wanted = self.state_dir.join(SCRATCH_FOLDER);
        let cannot = |error: std::io::Error| {
            format!(
                "no scratch folder can be made in {}: {error}",
                wanted.display()
            )
        };
        // Checked before anything is made, then again as it is once made.
        self.check(&real_of(&self.state_dir).map_err(cannot)?)?;
        private_folder(true)
            .create(&self.state_dir)
            .map_err(cannot)?;
        let state = real_of(&self.state_dir).map_err(cannot)?;
        self.check(&state)?;
        let base = state.join(SCRATCH_FOLDER);
        match private_folder(false).create(&base) {
            Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(cannot(error)),
            _ => {}
        }
        check_base(&base)?;
        Ok(base)
    }

    /// Why no tool can work in the state folder whose real path is `state`.
    fn check(&self, state: &Path) -> Result<(), String> {
        self.check_outside_repo(state)?;
        check_users(state).map_err(|why| {
            format!(
                "{why}; put it where only the user can write{} for type-based resolution",
                self.moved_with
            )
        })
    }

    /// Refuses a state folder, by its real path, that is inside the repo.
    fn check_outside_repo(&self, state: &Path) -> Result<(), String> {
        if let Some(repo) = &self.repo_dir
            && let Ok(repo) = std::fs::canonicalize(repo).map(plain)
            && state.starts_with(&repo)
        {
            return Err(format!(
                "the state folder {} is inside the repo being indexed, {}; put it outside the repo{} for type-based resolution",
                state.display(),
                repo.display(),
                self.moved_with
            ));
        }
        Ok(())
    }
}

/// The folder to ask a program in, so that it reads the same settings files above its folder as one
/// started in a scratch folder of `state_dir`: the state folder, or the nearest folder above it that
/// is there. None when another user can write there.
pub fn folder_to_ask_in(state_dir: &str) -> Option<PathBuf> {
    if state_dir.is_empty() {
        return None;
    }
    let state = real_of(&std::path::absolute(state_dir).ok()?).ok()?;
    check_users(&state).ok()?;
    let there = state.ancestors().find(|folder| folder.is_dir())?;
    Some(there.to_path_buf())
}

/// A scratch folder, removed when this is dropped.
#[derive(Debug)]
pub struct Scratch {
    folder: PathBuf,
    lock_file: PathBuf,
    /// Held while the folder is in use; None where the file system has no locks.
    _lock: Option<File>,
}

impl Scratch {
    /// The folder's absolute, real path.
    pub fn path(&self) -> &Path {
        &self.folder
    }
}

impl Drop for Scratch {
    /// Removes the folder, then its lock file. When the folder cannot be removed whole, the lock
    /// file stays, so a later run tries again.
    fn drop(&mut self) {
        if removed(&self.folder) {
            let _ = std::fs::remove_file(&self.lock_file);
        }
    }
}

/// Whether nothing is at `folder` any more, once it was asked to be removed.
fn removed(folder: &Path) -> bool {
    match std::fs::remove_dir_all(folder) {
        Ok(()) => true,
        Err(error) => error.kind() == ErrorKind::NotFound,
    }
}

/// A builder of folders open to their user alone. On Windows a folder has the access its parent
/// gives, which in the user's own folder is the user's.
fn private_folder(with_parents: bool) -> DirBuilder {
    let mut builder = DirBuilder::new();
    builder.recursive(with_parents);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
}

/// Makes a scratch folder in `base`, its lock taken first.
fn new_scratch(base: &Path) -> std::io::Result<Scratch> {
    for _ in 0..100 {
        let name = new_name();
        let lock_file = base.join(format!("{name}{LOCK_END}"));
        let opened = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&lock_file);
        let file = match opened {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        let lock = match file.try_lock() {
            // Between the file's making and its lock, another run may have taken it for one left
            // behind: then it is gone, or that run still holds it, and another name is tried.
            Ok(()) if !lock_file.exists() => continue,
            Err(TryLockError::WouldBlock) => continue,
            Ok(()) => Some(file),
            // With no lock to tell that the folder is in use, no lock file says it may be cleared.
            Err(TryLockError::Error(_)) => {
                drop(file);
                let _ = std::fs::remove_file(&lock_file);
                None
            }
        };
        let folder = base.join(&name);
        if let Err(error) = private_folder(false).create(&folder) {
            let _ = std::fs::remove_file(&lock_file);
            if error.kind() == ErrorKind::AlreadyExists {
                continue;
            }
            return Err(error);
        }
        return Ok(Scratch {
            folder,
            lock_file,
            _lock: lock,
        });
    }
    Err(std::io::Error::other("every name tried was taken"))
}

/// A name no other scratch folder has: this process, the time and a count. It is short, as Windows
/// limits a path's length.
fn new_name() -> String {
    static MADE: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64 & 0xffff_ffff);
    let count = MADE.fetch_add(1, Ordering::Relaxed);
    format!("{:x}-{now:x}-{count:x}", std::process::id())
}

/// Removes the scratch folders in `base` whose runs ended without removing them: those whose lock
/// can be taken. One whose lock is held, or cannot be asked for, is left alone, as is a folder with
/// no lock file. What cannot be removed stays for a later run.
fn clear_left_behind(base: &Path) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str().and_then(|n| n.strip_suffix(LOCK_END)) else {
            continue;
        };
        if name.is_empty() || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let lock_file = entry.path();
        let Ok(file) = OpenOptions::new().read(true).write(true).open(&lock_file) else {
            continue;
        };
        if file.try_lock().is_ok() && removed(&base.join(name)) {
            // The lock is held until the file is gone, so its maker never works under it.
            let _ = std::fs::remove_file(&lock_file);
        }
    }
}

/// The real path of `path`, whose last folders may not be there yet.
fn real_of(path: &Path) -> std::io::Result<PathBuf> {
    let mut missing = Vec::new();
    let mut there = path;
    loop {
        match std::fs::canonicalize(there) {
            Ok(real) => {
                let mut real = plain(real);
                real.extend(missing.iter().rev());
                return Ok(real);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                // A link to nothing is there, and its target is not known.
                if there.is_symlink() {
                    return Err(error);
                }
                let (Some(parent), Some(name)) = (there.parent(), there.file_name()) else {
                    return Err(error);
                };
                missing.push(name.to_os_string());
                there = parent;
            }
            Err(error) => return Err(error),
        }
    }
}

/// A real path as programs write it: on Windows, without the `\\?\` that `canonicalize` puts before
/// it, which many programs do not read.
pub(crate) fn plain(path: PathBuf) -> PathBuf {
    match path.to_str() {
        Some(text) if cfg!(windows) => PathBuf::from(HERE.plain(text)),
        _ => path,
    }
}

/// Refuses a folder for scratch folders that is a link or no folder, and one of another user's; the
/// user's own is made theirs alone.
fn check_base(base: &Path) -> Result<(), String> {
    let cannot = |why: &str| format!("no scratch folder can be made in {}: {why}", base.display());
    let there = std::fs::symlink_metadata(base).map_err(|error| cannot(&error.to_string()))?;
    if !there.is_dir() {
        return Err(cannot("it is a link or a file, not a folder"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if there.uid() != current_user() {
            return Err(cannot("it belongs to another user"));
        }
        if there.mode() & 0o777 != 0o700 {
            std::fs::set_permissions(base, std::fs::Permissions::from_mode(0o700))
                .map_err(|error| cannot(&error.to_string()))?;
        }
    }
    Ok(())
}

/// The user this process acts as.
#[cfg(unix)]
fn current_user() -> u32 {
    // SAFETY: geteuid takes nothing, changes nothing and always succeeds.
    unsafe { libc::geteuid() }
}

/// Refuses a state folder, by its real path, that another user can write to, itself or any folder
/// above it. Folders that are not there yet are made for the user alone, so they are not asked about.
#[cfg(unix)]
fn check_users(state: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let mut folders: Vec<&Path> = state.ancestors().collect();
    folders.reverse();
    let mut access = Vec::new();
    for folder in &folders {
        match std::fs::symlink_metadata(folder) {
            Ok(there) => access.push(Access {
                owner: there.uid(),
                group: there.gid(),
                mode: there.mode(),
            }),
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => {
                return Err(format!(
                    "who can write to {} is not known: {error}",
                    folder.display()
                ));
            }
        }
    }
    match open_to_others(&access, current_user()) {
        None => Ok(()),
        Some((at, why)) => Err(format!(
            "the state folder {} is not used for scratch folders: {} {why}",
            state.display(),
            folders[at].display()
        )),
    }
}

/// On Windows, who else can write to the state folder is not checked: neither its access control
/// list nor those of the folders above it are read. The default place, in the user's LOCALAPPDATA,
/// is the user's own; one the user names elsewhere is taken as given.
#[cfg(not(unix))]
fn check_users(_state: &Path) -> Result<(), String> {
    Ok(())
}

/// A folder's owner, group and mode.
#[cfg(unix)]
#[derive(Clone, Copy)]
struct Access {
    owner: u32,
    group: u32,
    mode: u32,
}

/// The rule for who can write to a folder and to those above it, given from the root down, for the
/// user `user`: the first folder that another user can write to, and how; None when there is none.
///
/// A folder is the user's when it belongs to the user or to root, and only they can write to it. The
/// sticky bit does not count: it keeps others from removing files, not from adding them. A folder
/// its group can write to is the user's too in two cases: when the group is the user's private one,
/// whose number is the user's, as many Linux systems set up; and when a folder above it lets nobody
/// else through. The rule reads owner and mode, not access lists.
#[cfg(unix)]
fn open_to_others(folders: &[Access], user: u32) -> Option<(usize, &'static str)> {
    let mut closed = false;
    for (at, folder) in folders.iter().enumerate() {
        let private_group = folder.group == user;
        if folder.owner != user && folder.owner != 0 {
            return Some((at, "belongs to another user"));
        }
        if folder.mode & 0o002 != 0 {
            return Some((at, "can be written to by every user"));
        }
        if folder.mode & 0o020 != 0 && !private_group && !closed {
            return Some((at, "can be written to by its group"));
        }
        let group_enters = folder.mode & 0o010 != 0 && !private_group;
        closed |= folder.mode & 0o001 == 0 && !group_enters;
    }
    None
}

/// Folders for tests that run a tool.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// A folder of a test's own that no other user can write to, nor to any folder above it, so a
    /// state folder in it can hold scratch folders. It is removed when this is dropped.
    pub(crate) struct PrivateFolder(pub(crate) PathBuf);

    impl PrivateFolder {
        /// In the system's temporary folder when that is the user's alone, else in the user's cache
        /// folder: Linux's temporary folder is every user's.
        pub(crate) fn new(name: &str) -> PrivateFolder {
            let named = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from);
            let cache = std::env::home_dir().map(|home| home.join(".cache"));
            let base = [Some(std::env::temp_dir()), named, cache]
                .into_iter()
                .flatten()
                .find(|base| real_of(base).is_ok_and(|real| check_users(&real).is_ok()))
                .expect("a folder that no other user can write to");
            let folder = base.join(format!("code-graph-{name}-{}", new_name()));
            private_folder(true).create(&folder).unwrap();
            PrivateFolder(std::fs::canonicalize(folder).map(plain).unwrap())
        }

        /// The path of a state folder in it, which is not there yet.
        pub(crate) fn state_dir(&self) -> String {
            self.0.join("state").to_string_lossy().into_owned()
        }

        /// The places of code-graph with that state folder, and nothing on the PATH.
        pub(crate) fn places(&self) -> CopyPlaces {
            places_in(&self.0.join("state"))
        }

        /// The place for scratch folders in that state folder.
        pub(crate) fn place(&self) -> ScratchPlace {
            ScratchPlace::open(&self.places(), None).unwrap()
        }
    }

    /// The places of code-graph with the state folder `state_dir`, and nothing on the PATH.
    pub(crate) fn places_in(state_dir: &Path) -> CopyPlaces {
        CopyPlaces {
            state_dir: state_dir.to_string_lossy().into_owned(),
            ..CopyPlaces::default()
        }
    }

    impl Drop for PrivateFolder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{PrivateFolder, places_in};
    use super::*;

    /// The names in a state folder's scratch folder, sorted.
    fn held(state_dir: &str) -> Vec<String> {
        let entries = std::fs::read_dir(Path::new(state_dir).join(SCRATCH_FOLDER)).unwrap();
        let mut names: Vec<String> = entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// Leaves in the place what a killed run leaves: a folder with a file, and its unlocked lock file.
    fn leave_behind(state_dir: &str, name: &str) -> PathBuf {
        let folder = Path::new(state_dir).join(SCRATCH_FOLDER).join(name);
        std::fs::create_dir_all(folder.join("repo")).unwrap();
        std::fs::write(folder.join("repo").join("a.py"), "").unwrap();
        std::fs::write(folder.with_extension("lock"), "").unwrap();
        folder
    }

    #[test]
    fn a_scratch_folder_is_real_empty_and_removed_with_what_it_holds() {
        let own = PrivateFolder::new("scratch-removed");
        let place = own.place();
        let scratch = place.make().unwrap();
        let folder = scratch.path().to_path_buf();
        assert!(folder.is_absolute());
        assert_eq!(folder, plain(std::fs::canonicalize(&folder).unwrap()));
        assert!(folder.starts_with(own.0.join("state").join(SCRATCH_FOLDER)));
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
        std::fs::create_dir(folder.join("repo")).unwrap();
        std::fs::write(folder.join("repo").join("a.py"), "").unwrap();
        drop(scratch);
        assert_eq!(held(&own.state_dir()), Vec::<String>::new());
    }

    #[test]
    fn a_scratch_folder_is_removed_after_a_failure() {
        let own = PrivateFolder::new("scratch-failure");
        let place = own.place();
        let fails = || -> Result<(), String> {
            let scratch = place.make()?;
            std::fs::write(scratch.path().join("a"), "").unwrap();
            Err("the tool failed".to_string())
        };
        assert!(fails().is_err());
        let panics = std::panic::catch_unwind(|| {
            let _scratch = place.make().unwrap();
            panic!("the tool panicked");
        });
        assert!(panics.is_err());
        assert_eq!(held(&own.state_dir()), Vec::<String>::new());
    }

    #[test]
    fn one_left_behind_is_cleared_and_those_in_use_or_unknown_stay() {
        let own = PrivateFolder::new("scratch-left");
        let place = own.place();
        let in_use = place.make().unwrap();
        let left = leave_behind(&own.state_dir(), "1-1-1");
        let unknown = Path::new(&own.state_dir())
            .join(SCRATCH_FOLDER)
            .join("other");
        std::fs::create_dir(&unknown).unwrap();
        let next = place.make().unwrap();
        assert!(!left.exists());
        assert!(!left.with_extension("lock").exists());
        assert!(unknown.exists());
        assert!(in_use.path().exists());
        assert_ne!(in_use.path(), next.path());
    }

    /// Set for the process a test starts of itself, which holds a scratch folder of this state
    /// folder until its input ends.
    const HOLDS_IN: &str = "CODE_GRAPH_TEST_HOLDS_SCRATCH_IN";

    /// Not a test of its own: what the process the next test starts does.
    #[test]
    fn holds_a_scratch_folder_when_asked() {
        let Ok(state_dir) = std::env::var(HOLDS_IN) else {
            return;
        };
        let scratch = ScratchPlace::open(&places_in(Path::new(&state_dir)), None)
            .unwrap()
            .make()
            .unwrap();
        println!("\nholds {}", scratch.path().display());
        let _ = std::io::Read::read(&mut std::io::stdin(), &mut [0]);
    }

    #[test]
    fn one_in_use_by_another_process_stays_until_that_process_is_killed() {
        use std::io::BufRead;
        let own = PrivateFolder::new("scratch-process");
        let place = own.place();
        let mut other = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "scratch::tests::holds_a_scratch_folder_when_asked",
            ])
            .args(["--nocapture", "--test-threads=1"])
            .env(HOLDS_IN, own.state_dir())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let lines = std::io::BufReader::new(other.stdout.take().unwrap()).lines();
        let folder = lines
            .map_while(Result::ok)
            .find_map(|line| line.strip_prefix("holds ").map(PathBuf::from))
            .expect("the other process says which folder it holds");
        drop(place.make().unwrap());
        assert!(folder.exists(), "a folder in use was removed");
        // `wait` closes the process's input, at which it would end by itself, so that is held till then.
        let input = other.stdin.take();
        other.kill().unwrap();
        other.wait().unwrap();
        drop(input);
        assert!(folder.exists(), "a killed process removes nothing");
        drop(place.make().unwrap());
        assert!(!folder.exists(), "a killed process's folder was kept");
        assert_eq!(held(&own.state_dir()), Vec::<String>::new());
    }

    #[test]
    fn many_runs_at_once_each_keep_their_own_folder() {
        let own = PrivateFolder::new("scratch-many");
        let place = own.place();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for i in 0..25 {
                        let scratch = place.make().unwrap();
                        let file = scratch.path().join("mine");
                        assert!(!file.exists());
                        std::fs::write(&file, i.to_string()).unwrap();
                        std::thread::yield_now();
                        assert_eq!(std::fs::read_to_string(&file).unwrap(), i.to_string());
                    }
                });
            }
        });
        assert_eq!(held(&own.state_dir()), Vec::<String>::new());
    }

    #[test]
    fn a_state_folder_that_cannot_be_made_is_named() {
        let own = PrivateFolder::new("scratch-file");
        let file = own.0.join("file");
        std::fs::write(&file, "").unwrap();
        let state = file.join("state");
        let why = ScratchPlace::open(&places_in(&state), None).unwrap_err();
        assert!(why.contains(&*state.to_string_lossy()), "{why}");
        assert!(ScratchPlace::open(&CopyPlaces::default(), None).is_err());
    }

    #[test]
    fn a_state_folder_inside_the_repo_is_refused_and_not_made() {
        let own = PrivateFolder::new("scratch-repo");
        let repo = own.0.join("repo");
        std::fs::create_dir(&repo).unwrap();
        let state = repo.join("deep").join("state");
        let why = ScratchPlace::open(&places_in(&state), Some(&repo)).unwrap_err();
        assert!(why.contains("is inside the repo being indexed"), "{why}");
        assert!(
            why.contains("put it outside the repo with CODE_GRAPH_STATE_DIR"),
            "{why}"
        );
        assert!(why.contains(&*state.to_string_lossy()), "{why}");
        assert!(!repo.join("deep").exists());
        // A folder beside the repo whose name starts with the repo's is not inside it.
        let beside = own.0.join("repo-state");
        assert!(ScratchPlace::open(&places_in(&beside), Some(&repo)).is_ok());
    }

    #[cfg(unix)]
    mod unix {
        use super::*;
        use std::os::unix::fs::{PermissionsExt, symlink};

        fn set_mode(path: &Path, mode: u32) {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }

        fn mode_of(path: &Path) -> u32 {
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777
        }

        const ME: u32 = 1000;
        const ROOT: u32 = 0;
        const OTHER: u32 = 1001;
        const USERS: u32 = 100;

        /// The folder of `(owner, group, mode)`s, from the root down, the rule refuses for ME.
        fn refused(folders: &[(u32, u32, u32)]) -> Option<usize> {
            let access: Vec<Access> = folders
                .iter()
                .map(|&(owner, group, mode)| Access { owner, group, mode })
                .collect();
            open_to_others(&access, ME).map(|(at, _)| at)
        }

        #[test]
        fn a_folder_is_the_users_when_only_they_or_root_can_write_to_it_and_above() {
            let root = (ROOT, ROOT, 0o755);
            assert_eq!(refused(&[root, root, (ME, ME, 0o700)]), None);
            assert_eq!(refused(&[root, root, (ME, USERS, 0o755)]), None);
            // Written to by everyone, itself or above it, with or without the sticky bit.
            assert_eq!(refused(&[root, (ME, ME, 0o777)]), Some(1));
            assert_eq!(
                refused(&[root, (ROOT, ROOT, 0o1777), (ME, ME, 0o700)]),
                Some(1)
            );
            assert_eq!(
                refused(&[root, (ROOT, ROOT, 0o777), (ME, ME, 0o700)]),
                Some(1)
            );
            // Another user's, itself or above it.
            assert_eq!(refused(&[root, (OTHER, OTHER, 0o755)]), Some(1));
            assert_eq!(
                refused(&[root, (OTHER, OTHER, 0o755), (ME, ME, 0o700)]),
                Some(1)
            );
        }

        #[test]
        fn a_group_that_can_write_counts_unless_it_is_private_or_shut_out() {
            let root = (ROOT, ROOT, 0o755);
            assert_eq!(refused(&[root, (ME, USERS, 0o775)]), Some(1));
            assert_eq!(
                refused(&[root, (ROOT, ROOT, 0o775), (ME, ME, 0o700)]),
                Some(1)
            );
            // The user's private group.
            assert_eq!(refused(&[root, (ME, ME, 0o755), (ME, ME, 0o775)]), None);
            // Below a folder that lets nobody else through.
            let shared = (ME, USERS, 0o775);
            assert_eq!(refused(&[root, (ME, USERS, 0o700), shared]), None);
            assert_eq!(refused(&[root, (ME, USERS, 0o740), shared]), None);
            assert_eq!(refused(&[root, (ME, ME, 0o750), shared]), None);
            // Its own mode shuts nobody out of the folder itself, and a group let through is not out.
            assert_eq!(refused(&[root, (ME, USERS, 0o770)]), Some(1));
            assert_eq!(refused(&[root, (ME, USERS, 0o750), shared]), Some(2));
            assert_eq!(refused(&[root, (ME, USERS, 0o711), shared]), Some(2));
        }

        #[test]
        fn scratch_folders_and_their_parents_are_open_to_the_user_alone() {
            let own = PrivateFolder::new("scratch-modes");
            let base = Path::new(&own.state_dir()).join(SCRATCH_FOLDER);
            let place = own.place();
            assert_eq!(mode_of(Path::new(&own.state_dir())), 0o700);
            set_mode(&base, 0o755);
            let scratch = place.make().unwrap();
            assert_eq!(mode_of(&base), 0o700);
            assert_eq!(mode_of(scratch.path()), 0o700);
        }

        #[test]
        fn a_state_folder_others_can_write_to_or_below_one_is_refused() {
            let own = PrivateFolder::new("scratch-shared");
            let shared = own.0.join("shared");
            std::fs::create_dir(&shared).unwrap();
            set_mode(&shared, 0o1777);
            for state in [shared.clone(), shared.join("deep").join("state")] {
                let why = ScratchPlace::open(&places_in(&state), None).unwrap_err();
                assert!(why.contains(&*state.to_string_lossy()), "{why}");
                let says = format!("{} can be written to by every user", shared.display());
                assert!(why.contains(&says), "{why}");
                assert!(
                    why.contains("only the user can write with CODE_GRAPH_STATE_DIR"),
                    "{why}"
                );
                // A host names no variable of code-graph's: it sets its own state folder.
                let host = CopyPlaces {
                    program: Some("acme".to_string()),
                    ..places_in(&state)
                };
                let why = ScratchPlace::open(&host, None).unwrap_err();
                assert!(
                    why.contains("only the user can write for type-based"),
                    "{why}"
                );
            }
            assert_eq!(std::fs::read_dir(&shared).unwrap().count(), 0);
            // By its real path: a link elsewhere does not hide it.
            let link = own.0.join("link");
            symlink(&shared, &link).unwrap();
            assert!(ScratchPlace::open(&places_in(&link), None).is_err());
            assert_eq!(folder_to_ask_in(&shared.to_string_lossy()), None);
        }

        #[test]
        fn a_folder_for_scratch_folders_that_is_a_link_is_refused() {
            let own = PrivateFolder::new("scratch-link");
            let state = own.0.join("state");
            let elsewhere = own.0.join("elsewhere");
            std::fs::create_dir(&state).unwrap();
            std::fs::create_dir(&elsewhere).unwrap();
            symlink(&elsewhere, state.join(SCRATCH_FOLDER)).unwrap();
            let why = ScratchPlace::open(&own.places(), None).unwrap_err();
            assert!(why.contains("it is a link or a file"), "{why}");
        }

        #[test]
        fn a_state_folder_that_cannot_be_written_is_named() {
            // Root writes to a folder whatever its mode says.
            if current_user() == 0 {
                return;
            }
            let own = PrivateFolder::new("scratch-read-only");
            let state = own.0.join("state");
            std::fs::create_dir(&state).unwrap();
            set_mode(&state, 0o500);
            let why = ScratchPlace::open(&own.places(), None).unwrap_err();
            set_mode(&state, 0o700);
            assert!(why.contains(&own.state_dir()), "{why}");
            assert!(ScratchPlace::open(&own.places(), None).is_ok());
        }
    }
}
