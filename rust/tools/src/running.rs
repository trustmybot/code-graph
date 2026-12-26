//! The processes a build starts while they run, so they can be stopped: those of one build when the
//! build beside it fails ([`ToolRun::stop`]), and every one when the program is interrupted
//! ([`stop_all`]). They are the language tools, the questions put to a program, such as its version,
//! and git. One that is stopped takes the programs it started with it.
//!
//! Every program this crate and the build crate run is started here, with [`start`], [`output_of`],
//! [`output_within`] or [`output_given`]: one started otherwise would outlive an interrupt. A build
//! that may be stopped runs its tools within a [`ToolRun`], which belongs to its thread, so the
//! adapters pass nothing along. A stopped tool looks like a failed one to its adapter: whoever ran
//! it asks [`stopped`] before it uses or keeps the answer.
use std::cell::RefCell;
use std::io::{Error, ErrorKind, Read, Write};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus};
use std::process::{Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::spawn::once_written;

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

/// Starts `command` as a tool of this thread's run; refused once the run is stopped. Nothing is
/// locked while it waits for a program still being written, so a stop or another start goes on.
pub fn start(command: &mut Command) -> std::io::Result<RunningTool> {
    once_written(|| start_now(command))
}

/// One try of [`start`].
fn start_now(command: &mut Command) -> std::io::Result<RunningTool> {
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
        loop {
            if let Some(status) = self.wait_within(Duration::MAX)? {
                return Ok(status);
            }
        }
    }

    /// `wait` for at most `limit`; `None` when the process still runs then.
    fn wait_within(&mut self, limit: Duration) -> std::io::Result<Option<ExitStatus>> {
        let began = Instant::now();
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
                return Ok(Some(status));
            }
            if began.elapsed() > limit {
                return Ok(None);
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

/// What a process writes to `stream`, read on a thread of its own, so a full pipe never holds it.
fn read_all(stream: Option<impl Read + Send + 'static>) -> JoinHandle<std::io::Result<Vec<u8>>> {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut stream) = stream {
            stream.read_to_end(&mut bytes)?;
        }
        Ok(bytes)
    })
}

/// What a thread that reads or writes a process's stream gave.
fn joined<T>(thread: JoinHandle<std::io::Result<T>>) -> std::io::Result<T> {
    thread
        .join()
        .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

/// `Command::output` for a tool of this thread's run: runs `command` with no input to its end.
pub fn output_of(command: &mut Command) -> std::io::Result<Output> {
    command.stdin(Stdio::null());
    let tool = start_piped(command)?;
    output_to_end(tool)
}

/// `output_of` with `input` on the program's standard input; an error too when it did not take all
/// of it.
pub fn output_given(command: &mut Command, input: &[u8]) -> std::io::Result<Output> {
    command.stdin(Stdio::piped());
    let mut tool = start_piped(command)?;
    let (stdin, input) = (tool.stdin.take(), input.to_vec());
    // Written from a thread, so the output never fills its pipe while the input is still going in.
    let writer = std::thread::spawn(move || match stdin {
        Some(mut stdin) => stdin.write_all(&input),
        None => Ok(()),
    });
    let output = output_to_end(tool)?;
    joined(writer)?;
    Ok(output)
}

/// `output_of` for a program that has `limit` to end. One that has not is killed with those it
/// started, its run told that it ran short of time, and the answer is `None`.
pub fn output_within(command: &mut Command, limit: Duration) -> std::io::Result<Option<Output>> {
    command.stdin(Stdio::null());
    let mut tool = start_piped(command)?;
    let (stdout, stderr) = (read_all(tool.stdout.take()), read_all(tool.stderr.take()));
    let Some(status) = tool.wait_within(limit)? else {
        mark_short();
        tool.kill();
        return Ok(None);
    };
    Ok(Some(Output {
        status,
        stdout: joined(stdout)?,
        stderr: joined(stderr)?,
    }))
}

fn start_piped(command: &mut Command) -> std::io::Result<RunningTool> {
    start(command.stdout(Stdio::piped()).stderr(Stdio::piped()))
}

/// The output of a tool started with both its streams piped, once it ends.
fn output_to_end(mut tool: RunningTool) -> std::io::Result<Output> {
    let errors = read_all(tool.stderr.take());
    let mut stdout = Vec::new();
    if let Some(mut stream) = tool.stdout.take() {
        stream.read_to_end(&mut stdout)?;
    }
    let stderr = joined(errors)?;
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

    #[test]
    fn a_program_that_does_not_end_in_its_time_is_killed_with_what_it_started() {
        let run = Arc::new(ToolRun::default());
        let within = |script: &str, limit| {
            run.within(|| output_within(&mut sh(script), Duration::from_millis(limit)).unwrap())
        };
        // More than a pipe holds.
        let answer = within("head -c 200000 /dev/zero; echo err >&2; exit 3", 20_000).unwrap();
        assert_eq!(
            (answer.status.code(), answer.stdout.len(), &*answer.stderr),
            (Some(3), 200_000, &b"err\n"[..])
        );
        assert!(!run.ran_short());
        let note = std::env::temp_dir().join(format!("code-graph-within-{}", std::process::id()));
        let script = format!("sleep 30 & echo $! > '{}'; wait", note.display());
        assert!(within(&script, 1_000).is_none());
        assert!(run.ran_short());
        let grandchild: u32 = std::fs::read_to_string(&note)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        std::fs::remove_file(&note).unwrap();
        let began = Instant::now();
        while runs(grandchild) {
            assert!(began.elapsed() < Duration::from_secs(5), "it still runs");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_program_reads_the_input_it_is_given_and_a_stopped_run_starts_none() {
        let input = vec![b'x'; 200_000];
        let answer = output_given(&mut sh("cat"), &input).unwrap();
        assert!(answer.status.success() && answer.stdout == input);
        let run = Arc::new(ToolRun::default());
        run.stop();
        run.within(|| {
            let refused = [
                output_of(&mut sh("true")).err(),
                output_given(&mut sh("cat"), b"").err(),
                output_within(&mut sh("true"), Duration::from_secs(1)).err(),
            ];
            assert!(refused.iter().all(|error| {
                error
                    .as_ref()
                    .is_some_and(|error| error.to_string() == STOPPED)
            }));
        });
    }
}
