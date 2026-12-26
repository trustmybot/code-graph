//! The processes a build starts while they run, so they can be stopped: those of one build when the
//! build beside it fails ([`ToolRun::stop`]), and every one when the program is interrupted
//! ([`stop_all`]). They are the language tools, the questions put to a program, such as its version,
//! and git. One that is stopped takes the programs it started with it.
//!
//! In a program that asks for it ([`use_own_groups`]) each starts in a process group of its own, so
//! what it left running is found by the group once it has ended, when no parent leads to it any
//! more. What is left in the group ends with the tool: at its end, when it is stopped or when its
//! adapter drops it.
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

/// A process this program started.
struct Started {
    child: Child,
    /// Whether it leads a process group of its own.
    own_group: bool,
    /// Whether its end was collected: from then on the system may give its number to another.
    collected: bool,
}

impl Started {
    /// How the process ended, `None` while it runs. What it left in its group is ended first, while
    /// its number, which is the group's too, is still its own.
    fn ended(&mut self) -> std::io::Result<Option<ExitStatus>> {
        #[cfg(unix)]
        if self.own_group && !self.collected {
            if !has_ended(self.child.id())? {
                return Ok(None);
            }
            send_kill(-(self.child.id() as libc::pid_t));
        }
        let status = self.child.try_wait()?;
        self.collected |= status.is_some();
        Ok(status)
    }

    /// Kills the process, those it started and what is left in its group: they would run on
    /// without it.
    fn kill(&mut self) {
        if self.collected {
            return;
        }
        let started = descendants(self.child.id());
        let _ = self.child.kill();
        #[cfg(unix)]
        {
            if self.own_group {
                send_kill(-(self.child.id() as libc::pid_t));
            }
            for process in started {
                send_kill(process as libc::pid_t);
            }
        }
        #[cfg(not(unix))]
        drop(started);
    }
}

/// Sends SIGKILL to a process, or to a group by its number made negative.
#[cfg(unix)]
fn send_kill(process: libc::pid_t) {
    // SAFETY: kill takes two numbers and touches no memory of this process.
    unsafe { libc::kill(process, libc::SIGKILL) };
}

/// Whether a child of this program has ended, its end left to be collected.
#[cfg(unix)]
fn has_ended(process: u32) -> std::io::Result<bool> {
    // SAFETY: the call writes only to the struct it is given, for which all zeros is a value.
    let (answer, about) = unsafe {
        let mut about: libc::siginfo_t = std::mem::zeroed();
        let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
        let answer = libc::waitid(libc::P_PID, process as libc::id_t, &mut about, options);
        (answer, about)
    };
    if answer == 0 {
        Ok(about.si_signo != 0)
    } else {
        Err(Error::last_os_error())
    }
}

/// A process being run, and the run it belongs to.
struct Running {
    started: Arc<Mutex<Started>>,
    run: Option<Arc<ToolRun>>,
}

/// Every process being run. It is locked while one is started, so none starts unseen by a stop.
static RUNNING: Mutex<Vec<Running>> = Mutex::new(Vec::new());

/// Whether [`stop_all`] was called: no tool starts any more.
static ALL_STOPPED: AtomicBool = AtomicBool::new(false);

/// Whether each process starts in a group of its own.
static OWN_GROUPS: AtomicBool = AtomicBool::new(false);

/// Starts each process from now on in a process group of its own. Only for a program that calls
/// [`stop_all`] on every signal a terminal sends to its group: the signal no longer reaches the
/// tools. A host that runs code-graph in its own process may not, so its tools stay in its group.
/// Windows has no such groups.
pub fn use_own_groups() {
    OWN_GROUPS.store(true, Ordering::SeqCst);
}

thread_local! {
    /// The run the tools started on this thread belong to.
    static CURRENT: RefCell<Option<Arc<ToolRun>>> = const { RefCell::new(None) };
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The tools of one build, or of a caller's work that holds builds.
#[derive(Default)]
pub struct ToolRun {
    stopped: AtomicBool,
    ran_short: AtomicBool,
    /// The run this one is part of: a stop of it stops this one too.
    whole: Option<Arc<ToolRun>>,
}

/// `run`, for another thread: the tools it starts there belong to this thread's run.
pub fn carried<T>(run: impl FnOnce() -> T) -> impl FnOnce() -> T {
    let current = CURRENT.with_borrow(Clone::clone);
    move || match current {
        Some(current) => current.within(run),
        None => run(),
    }
}

impl ToolRun {
    /// A run that is part of this thread's run, when there is one.
    pub fn part() -> Arc<Self> {
        Arc::new(ToolRun {
            whole: CURRENT.with_borrow(Clone::clone),
            ..ToolRun::default()
        })
    }

    /// This run and those it is part of, from the inside out.
    fn with_wholes(&self) -> impl Iterator<Item = &ToolRun> {
        std::iter::successors(Some(self), |run| run.whole.as_deref())
    }

    fn is_stopped(&self) -> bool {
        self.with_wholes()
            .any(|run| run.stopped.load(Ordering::SeqCst))
    }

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
                .is_some_and(|run| run.with_wholes().any(|run| std::ptr::eq(run, &**self)))
            {
                locked(&running.started).kill();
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
        locked(&running.started).kill();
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
        || CURRENT.with_borrow(|run| run.as_ref().is_some_and(|run| run.is_stopped()))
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
    started: Arc<Mutex<Started>>,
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
    let own_group = OWN_GROUPS.load(Ordering::SeqCst);
    #[cfg(unix)]
    if own_group {
        std::os::unix::process::CommandExt::process_group(command, 0);
    }
    let mut child = command.spawn().inspect_err(|error| {
        if matches!(error.kind(), ErrorKind::OutOfMemory | ErrorKind::WouldBlock) {
            mark_short();
        }
    })?;
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let started = Arc::new(Mutex::new(Started {
        child,
        own_group,
        collected: false,
    }));
    let run = CURRENT.with_borrow(Clone::clone);
    running.push(Running {
        started: started.clone(),
        run: run.clone(),
    });
    Ok(RunningTool {
        started,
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
            if let Some(status) = locked(&self.started).ended()? {
                if let Some(run) = &self.run
                    && !self.ended_by_adapter
                    && !run.is_stopped()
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
        locked(&self.started).kill();
        let _ = self.wait();
    }
}

impl Drop for RunningTool {
    fn drop(&mut self) {
        locked(&RUNNING).retain(|running| !Arc::ptr_eq(&running.started, &self.started));
        // From here no stop finds it, so nothing of it may be left.
        let mut started = locked(&self.started);
        if !started.collected {
            started.kill();
            let _ = started.child.wait();
            started.collected = true;
        }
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
        let mut last = kept.started.lock().unwrap();
        assert!(last.ended().unwrap().is_none(), "the other run's goes on");
        drop(last);
        kept.kill();
        assert!(!other.ran_short(), "its adapter killed it");
    }

    fn until(what: &str, done: impl Fn() -> bool) {
        let began = Instant::now();
        while !done() {
            assert!(began.elapsed() < Duration::from_secs(5), "never: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Starts a program that ends at once and leaves another running, whose number it gives.
    fn start_one_that_leaves_another() -> (RunningTool, u32) {
        let mut tool =
            start(sh("sleep 30 >/dev/null 2>&1 & echo $!").stdout(Stdio::piped())).unwrap();
        let mut line = String::new();
        BufReader::new(tool.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let ended = tool.started.lock().unwrap().child.id();
        until("it ends", || has_ended(ended).unwrap());
        (tool, line.trim().parse().unwrap())
    }

    #[test]
    fn what_an_ended_program_left_running_ends_with_a_stop_a_wait_or_the_tool_dropped() {
        use_own_groups();
        let run = Arc::new(ToolRun::default());
        let (mut tool, left) = run.within(start_one_that_leaves_another);
        assert!(runs(left));
        run.stop();
        until("the stop ends it", || !runs(left));
        assert!(tool.wait().unwrap().success(), "its own end is kept");
        let (mut tool, left) = start_one_that_leaves_another();
        assert!(tool.wait().unwrap().success());
        until("the wait ends it", || !runs(left));
        let (tool, left) = start_one_that_leaves_another();
        drop(tool);
        until("the drop ends it", || !runs(left));
    }

    #[test]
    fn a_stop_of_a_whole_run_ends_the_tools_of_its_parts_on_other_threads() {
        let whole = Arc::new(ToolRun::default());
        whole.within(|| {
            let carry = carried(|| {
                let part = ToolRun::part();
                let mut tool = part.within(|| start(&mut sh("sleep 30")).unwrap());
                whole.stop();
                assert!(by_signal(tool.wait().unwrap()));
                assert!(!part.ran_short() && part.within(stopped));
            });
            std::thread::scope(|scope| scope.spawn(carry).join().unwrap());
        });
        assert!(!stopped());
        let whole = Arc::new(ToolRun::default());
        whole.within(ToolRun::part).stop();
        assert!(!whole.within(stopped), "a part's stop leaves the whole");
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
