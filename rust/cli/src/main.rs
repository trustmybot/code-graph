//! The standalone `code-graph` program (docs/RUST_MIGRATION.md, "Step 1: the read side"): the read
//! commands, `mcp`, and the commands that build, index and tools, with exit codes 0 on success, 1
//! on a failure it explains and 2 on a usage error (docs/RUST_MIGRATION.md, "Step 4: the rest, and
//! the switch").
mod build_commands;

use code_graph_cli::commands::{COMMANDS, Fail};
use code_graph_cli::repo::Here;
use code_graph_cli::{args, mcp, repo, usage, version};
use code_graph_read::GraphError;
use std::io::Write;
use std::process::ExitCode;

/// What a run writes and its exit code.
struct Run {
    out: Vec<String>,
    err: Vec<String>,
    code: u8,
}

impl Run {
    fn out(text: impl Into<String>, code: u8) -> Self {
        Run {
            out: vec![text.into()],
            err: Vec::new(),
            code,
        }
    }

    fn err(text: impl Into<String>, code: u8) -> Self {
        Run {
            out: Vec::new(),
            err: vec![text.into()],
            code,
        }
    }
}

/// `runCli(args)` for every command but the build ones and `mcp`'s serving.
fn run_command(name: &str, rest: &[String], here: &Here) -> Run {
    let Some(command) = COMMANDS.iter().find(|command| command.name == name) else {
        return Run::err(
            format!("{}: no command {name}\n{}", repo::PROGRAM, usage::USAGE),
            2,
        );
    };
    match (command.run)(rest, here) {
        Ok(out) => Run {
            out,
            err: Vec::new(),
            code: 0,
        },
        Err(fail) => failed(name, command.usage, fail),
    }
}

fn failed(name: &str, usage: &str, fail: Fail) -> Run {
    match fail {
        Fail::Usage(message) => {
            Run::err(format!("{} {name}: {message}\n{usage}", repo::PROGRAM), 2)
        }
        Fail::Failure(message) | Fail::Graph(GraphError { message, .. }) => {
            Run::err(format!("{} {name}: {message}", repo::PROGRAM), 1)
        }
    }
}

/// `mcpCommand(args)`: the repo to serve, or what the command line got wrong.
fn mcp_repo(rest: &[String], here: &Here) -> Result<Option<String>, Fail> {
    let values = args::parse(rest, &[]).map_err(Fail::Usage)?;
    if values.flag("help") {
        return Ok(None);
    }
    if !values.positionals.is_empty() {
        return Err(Fail::Usage(format!(
            "mcp takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    if values.flag("json") {
        return Err(Fail::Usage(
            "mcp speaks MCP on stdout and takes no --json".into(),
        ));
    }
    repo::repo_top(here, values.text("repo"))
        .map(Some)
        .map_err(Fail::Failure)
}

/// A command that builds or sets up the graph.
type BuildCommand = fn(&[String], &Here) -> Result<build_commands::Done, Fail>;

/// `index` or `tools`, which write to both streams and pick their own exit code.
fn run_build(name: &str, rest: &[String], here: &Here) -> Run {
    let (run, usage): (BuildCommand, &str) = if name == "index" {
        (build_commands::index, usage::INDEX_USAGE)
    } else {
        (build_commands::tools, usage::TOOLS_USAGE)
    };
    match run(rest, here) {
        Ok(done) => Run {
            out: done.out,
            err: done.err,
            code: done.code,
        },
        Err(fail) => failed(name, usage, fail),
    }
}

fn write(run: &Run) {
    let mut stdout = std::io::stdout().lock();
    for text in &run.out {
        let _ = writeln!(stdout, "{text}");
    }
    let _ = stdout.flush();
    let mut stderr = std::io::stderr().lock();
    for text in &run.err {
        let _ = writeln!(stderr, "{text}");
    }
}

/// Stops the language tools when a signal asks the program to end, then ends as the signal would
/// have it: a host or `kill` sends it to the program alone, and the tools run in process groups of
/// their own, which the terminal's signals do not reach. A signal the caller had the program ignore, as `nohup` does, stays ignored. Windows has
/// no such signals: it ends every program of the console on Ctrl+C.
#[cfg(unix)]
fn stop_tools_when_interrupted() {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGQUIT, SIGTERM};
    let ignored = |signal: i32| {
        // SAFETY: with no new action the call only writes the present one to the struct it is
        // given, for which all zeros is a value.
        unsafe {
            let mut now: libc::sigaction = std::mem::zeroed();
            libc::sigaction(signal, std::ptr::null(), &mut now) == 0
                && now.sa_sigaction == libc::SIG_IGN
        }
    };
    let heard: Vec<i32> = [SIGHUP, SIGINT, SIGQUIT, SIGTERM]
        .into_iter()
        .filter(|signal| !ignored(*signal))
        .collect();
    // With no way to hear them, the signals end the program as they always do.
    if let Ok(mut signals) = signal_hook::iterator::Signals::new(heard) {
        std::thread::spawn(move || {
            if let Some(signal) = signals.forever().next() {
                code_graph_tools::running::stop_all();
                let _ = signal_hook::low_level::emulate_default_handler(signal);
            }
        });
        code_graph_tools::running::use_own_groups();
    }
}

fn main() -> ExitCode {
    #[cfg(unix)]
    stop_tools_when_interrupted();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let here = Here::now();
    let Some((name, rest)) = args.split_first() else {
        write(&Run::err(usage::USAGE, 2));
        return ExitCode::from(2);
    };
    let run = match name.as_str() {
        "--help" | "-h" | "help" => Run::out(usage::USAGE, 0),
        "--version" | "-V" => Run::out(version::version_line(), 0),
        "mcp" => match mcp_repo(rest, &here) {
            Ok(None) => Run::out(usage::MCP_USAGE, 0),
            Ok(Some(repo)) => match mcp::serve(repo, here.env, None) {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Run::err(format!("{} mcp: {error}", repo::PROGRAM), 1),
            },
            Err(fail) => failed("mcp", usage::MCP_USAGE, fail),
        },
        "index" | "tools" => run_build(name, rest, &here),
        _ => run_command(name, rest, &here),
    };
    // The tools were stopped by a signal, so the answer is not whole: the program ends by that signal
    // (`stop_tools_when_interrupted`), never by a failure the stop caused.
    while code_graph_tools::running::stopped() {
        std::thread::park();
    }
    write(&run);
    ExitCode::from(run.code)
}
