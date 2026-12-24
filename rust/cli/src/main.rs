//! The standalone `code-graph` program (docs/RUST_MIGRATION.md, "Step 1: the read side"): the read
//! commands, `mcp`, and the commands that build, index and tools, with exit codes 0 on success, 1
//! on a failure it explains and 2 on a usage error (docs/RUST_MIGRATION.md, "Step 4: the rest, and
//! the switch").
mod build_commands;

use code_graph_cli::commands::{COMMANDS, Fail};
use code_graph_cli::{args, mcp, repo, usage};
use code_graph_read::GraphError;
use std::io::Write;
use std::path::Path;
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
fn run_command(name: &str, rest: &[String], cwd: &Path) -> Run {
    let Some(command) = COMMANDS.iter().find(|command| command.name == name) else {
        return Run::err(
            format!("{}: no command {name}\n{}", repo::PROGRAM, usage::USAGE),
            2,
        );
    };
    match (command.run)(rest, cwd) {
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
fn mcp_repo(rest: &[String], cwd: &Path) -> Result<Option<String>, Fail> {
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
    repo::repo_top(cwd, values.text("repo"))
        .map(Some)
        .map_err(Fail::Failure)
}

/// A command that builds or sets up the graph.
type BuildCommand = fn(&[String], &Path) -> Result<build_commands::Done, Fail>;

/// `index` or `tools`, which write to both streams and pick their own exit code.
fn run_build(name: &str, rest: &[String], cwd: &Path) -> Run {
    let (run, usage): (BuildCommand, &str) = if name == "index" {
        (build_commands::index, usage::INDEX_USAGE)
    } else {
        (build_commands::tools, usage::TOOLS_USAGE)
    };
    match run(rest, cwd) {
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

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = repo::current_dir();
    let Some((name, rest)) = args.split_first() else {
        write(&Run::err(usage::USAGE, 2));
        return ExitCode::from(2);
    };
    let run = match name.as_str() {
        "--help" | "-h" | "help" => Run::out(usage::USAGE, 0),
        "mcp" => match mcp_repo(rest, &cwd) {
            Ok(None) => Run::out(usage::MCP_USAGE, 0),
            Ok(Some(repo)) => match mcp::serve(repo) {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Run::err(format!("{} mcp: {error}", repo::PROGRAM), 1),
            },
            Err(fail) => failed("mcp", usage::MCP_USAGE, fail),
        },
        "index" | "tools" => run_build(name, rest, &cwd),
        _ => run_command(name, rest, &cwd),
    };
    write(&run);
    ExitCode::from(run.code)
}
