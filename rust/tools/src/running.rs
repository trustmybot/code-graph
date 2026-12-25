//! The language tools' processes while they run, so they can be stopped: those of one build when the
//! build beside it fails ([`ToolRun::stop`]), and every one when the program is interrupted
//! ([`stop_all`]). A tool that is stopped takes the programs it started with it.
//!
//! A build that may be stopped runs its tools within a [`ToolRun`], which belongs to its thread, so
//! the adapters start their programs with [`start`] and [`output_of`] and pass nothing along. A
//! stopped tool looks like a failed one to its adapter: whoever ran it asks [`stopped`] before it
//! uses the answer.
use std::cell::RefCell;
use std::io::{Error, ErrorKind, Read};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};
use std::process::{Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Why a tool of a stopped build is not started, and why its build gives no answer.
pub const STOPPED: &str = "stopped, as the program was interrupted or the build beside it failed";

/// The longest wait between two looks at whether a process has ended.
const LONGEST_PAUSE: Duration = Duration::from_millis(10);

/// A process being run, and the run it belongs to.
struct Running {
    child: Arc<Mutex<Child>>,
    run: Option<Arc<ToolRun>>,
}

/// Every process being run. It is locked while one is started, so none starts unseen by a stop.
static RUNNING: Mutex<Vec<Running>> = Mutex::new(Vec::new());

/// Whether [`stop_all`] was called: no tool starts any more.
static ALL_STOPPED: AtomicBool = AtomicBool::new(false);

thread_local! {
    /// The run the tools started on this thread belong to.
    static CURRENT: RefCell<Option<Arc<ToolRun>>> = const { RefCell::new(None) };
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The tools of one build.
#[derive(Default)]
pub struct ToolRun {
    stopped: AtomicBool,
    ran_short: AtomicBool,
}

impl ToolRun {
    /// What `run` gives; the tools it starts on this thread belong to this run.
    pub fn within<T>(self: &Arc<Self>, run: impl FnOnce() -> T) -> T {
        struct Restored(Option<Arc<ToolRun>>);
        impl Drop for Restored {
            fn drop(&mut self) {
                CURRENT.set(self.0.take());
            }
        }
        let _before = Restored(CURRENT.replace(Some(self.clone())));
        run()
    }

    /// Stops the run's tools; it starts no more.
    pub fn stop(self: &Arc<Self>) {
        self.stopped.store(true, Ordering::SeqCst);
        for running in locked(&RUNNING).iter() {
            if running
                .run
                .as_ref()
                .is_some_and(|run| Arc::ptr_eq(run, self))
            {
                kill(&running.child);
            }
        }
    }

    /// Whether one of the run's tools ran short of memory or time: the system refused to start it
    /// or ended it by a signal, or its adapter stopped waiting for it ([`mark_short`]). By itself
    /// it may do better; a tool that fails for another reason would fail alike.
    pub fn ran_short(&self) -> bool {
        self.ran_short.load(Ordering::SeqCst)
    }
}

/// Stops every tool of the program, for one that is about to end; none starts any more.
pub fn stop_all() {
    ALL_STOPPED.store(true, Ordering::SeqCst);
    for running in locked(&RUNNING).iter() {
        kill(&running.child);
    }
}

/// Tells that a tool of this thread's run did not answer in the time it has, or could not start for
/// want of memory.
pub fn mark_short() {
    CURRENT.with_borrow(|run| {
        if let Some(run) = run {
            run.ran_short.store(true, Ordering::SeqCst);
        }
    });
}

/// Whether the tools of this thread's build were stopped, so its answers are none.
pub fn stopped() -> bool {
    ALL_STOPPED.load(Ordering::SeqCst)
        || CURRENT.with_borrow(|run| {
            run.as_ref()
                .is_some_and(|run| run.stopped.load(Ordering::SeqCst))
        })
}

/// Kills a process that has not ended, then those it started: they would run on without it.
fn kill(child: &Mutex<Child>) {
    let mut child = locked(child);
    // An ended process may have given its number to another.
    if !matches!(child.try_wait(), Ok(None)) {
        return;
    }
    let started = descendants(child.id());
    let _ = child.kill();
    #[cfg(unix)]
    for process in started {
        // SAFETY: kill takes two numbers and touches no memory of this process.
        unsafe { libc::kill(process as libc::pid_t, libc::SIGKILL) };
    }
    #[cfg(not(unix))]
    drop(started);
}

/// The processes that `process` started and those they did, by number.
fn descendants(process: u32) -> Vec<u32> {
    let mut found = children(process);
    let mut at = 0;
    while at < found.len() {
        for child in children(found[at]) {
            if !found.contains(&child) {
                found.push(child);
            }
        }
        at += 1;
    }
    found
}

/// The processes that `process` started and that still run; none when the system does not say.
#[cfg(target_os = "macos")]
fn children(process: u32) -> Vec<u32> {
    let mut found = [0 as libc::pid_t; 1024];
    // SAFETY: the buffer is given with its size in bytes, and the call writes no more than that.
    unsafe {
        libc::proc_listchildpids(
            process as libc::pid_t,
            found.as_mut_ptr().cast(),
            size_of_val(&found) as libc::c_int,
        )
    };
    let numbers = found.into_iter().filter(|number| *number > 0);
    numbers.map(|number| number as u32).collect()
}

/// The processes that `process` started and that still run; none when the system does not say.
#[cfg(target_os = "linux")]
fn children(process: u32) -> Vec<u32> {
    let Ok(threads) = std::fs::read_dir(format!("/proc/{process}/task")) else {
        return Vec::new();
    };
    threads
        .flatten()
        .filter_map(|thread| std::fs::read_to_string(thread.path().join("children")).ok())
        .flat_map(|text| {
            text.split_whitespace()
                .filter_map(|number| number.parse().ok())
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Elsewhere the system is not asked: a stop ends the tool alone.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn children(_process: u32) -> Vec<u32> {
    Vec::new()
}

/// A tool's process, which a stop of its run ends.
pub struct RunningTool {
    child: Arc<Mutex<Child>>,
    run: Option<Arc<ToolRun>>,
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
    /// Whether its adapter killed it.
    ended_by_adapter: bool,
}

/// Starts `command` as a tool of this thread's run; refused once the run is stopped.
pub fn start(command: &mut Command) -> std::io::Result<RunningTool> {
    let mut running = locked(&RUNNING);
    if stopped() {
        return Err(Error::new(ErrorKind::Interrupted, STOPPED));
    }
    let mut child = command.spawn().inspect_err(|error| {
        if matches!(error.kind(), ErrorKind::OutOfMemory | ErrorKind::WouldBlock) {
            mark_short();
        }
    })?;
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let child = Arc::new(Mutex::new(child));
    let run = CURRENT.with_borrow(Clone::clone);
    running.push(Running {
        child: child.clone(),
        run: run.clone(),
    });
    Ok(RunningTool {
        child,
        run,
        stdin,
        stdout,
        stderr,
        ended_by_adapter: false,
    })
}

impl RunningTool {
    /// Waits until the process ends, looking again and again: a wait that holds the process would
    /// keep a stop from killing it.
    pub fn wait(&mut self) -> std::io::Result<ExitStatus> {
        let mut pause = Duration::from_millis(1);
        loop {
            if let Some(status) = locked(&self.child).try_wait()? {
                if let Some(run) = &self.run
                    && !self.ended_by_adapter
                    && !run.stopped.load(Ordering::SeqCst)
                    && by_signal(status)
                {
                    run.ran_short.store(true, Ordering::SeqCst);
                }
                return Ok(status);
            }
            std::thread::sleep(pause);
            pause = (pause * 2).min(LONGEST_PAUSE);
        }
    }

    /// Kills the process and those it started, and waits for its end.
    pub fn kill(&mut self) {
        self.ended_by_adapter = true;
        kill(&self.child);
        let _ = self.wait();
    }
}

impl Drop for RunningTool {
    fn drop(&mut self) {
        locked(&RUNNING).retain(|running| !Arc::ptr_eq(&running.child, &self.child));
    }
}

/// Whether a signal ended the process.
fn by_signal(status: ExitStatus) -> bool {
    #[cfg(unix)]
    return std::os::unix::process::ExitStatusExt::signal(&status).is_some();
    #[cfg(not(unix))]
    return {
        let _ = status;
        false
    };
}

/// `Command::output` for a tool of this thread's run: runs `command` with no input to its end.
pub fn output_of(command: &mut Command) -> std::io::Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut tool = start(command)?;
    let errors = tool.stderr.take().map(|mut stream| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stream.read_to_end(&mut bytes).map(|_| bytes)
        })
    });
    let mut stdout = Vec::new();
    if let Some(mut stream) = tool.stdout.take() {
        stream.read_to_end(&mut stdout)?;
    }
    let stderr = match errors.map(|thread| thread.join()) {
        Some(Ok(bytes)) => bytes?,
        _ => Vec::new(),
    };
    Ok(Output {
        status: tool.wait()?,
        stdout,
        stderr,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::time::Instant;

    fn sh(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    /// Whether a process of this number is there.
    fn runs(process: u32) -> bool {
        // SAFETY: signal 0 is sent to no process; the call only asks whether it is there.
        unsafe { libc::kill(process as libc::pid_t, 0) == 0 }
    }

    #[test]
    fn a_stop_ends_the_run_s_tool_with_what_it_started_and_no_other_run_s() {
        let (one, other) = (Arc::new(ToolRun::default()), Arc::new(ToolRun::default()));
        let mut kept = other.within(|| start(&mut sh("sleep 30")).unwrap());
        let mut tool =
            one.within(|| start(sh("sleep 30 & echo $!; wait").stdout(Stdio::piped())).unwrap());
        let mut line = String::new();
        BufReader::new(tool.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let grandchild: u32 = line.trim().parse().unwrap();
        assert!(runs(grandchild));
        one.stop();
        assert!(by_signal(tool.wait().unwrap()));
        let began = Instant::now();
        while runs(grandchild) {
            assert!(began.elapsed() < Duration::from_secs(5), "it still runs");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!one.ran_short(), "code-graph stopped it");
        let refused = one.within(|| start(&mut sh("true")).err().unwrap());
        assert_eq!(refused.to_string(), STOPPED);
        assert!(one.within(stopped) && !other.within(stopped) && !stopped());
        let mut last = kept.child.lock().unwrap();
        assert!(
            last.try_wait().unwrap().is_none(),
            "the other run's goes on"
        );
        drop(last);
        kept.kill();
        assert!(!other.ran_short(), "its adapter killed it");
    }

    #[test]
    fn a_tool_a_signal_ended_is_told_and_one_that_fails_is_not() {
        let run = Arc::new(ToolRun::default());
        let failed = run.within(|| output_of(&mut sh("echo out; echo err >&2; exit 3")).unwrap());
        assert_eq!(
            (failed.status.code(), &*failed.stdout, &*failed.stderr),
            (Some(3), &b"out\n"[..], &b"err\n"[..])
        );
        assert!(!run.ran_short());
        run.within(|| output_of(&mut sh("kill -9 $$")).unwrap());
        assert!(run.ran_short());
    }
}
