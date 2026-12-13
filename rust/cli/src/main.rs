//! The standalone `code-graph` program (docs/RUST_MIGRATION.md, "Step 1: the read side"): the
//! twin of src/cli/run.ts for the read commands and `mcp`, with the same output, refusals and exit
//! codes: 0 on success, 1 on a failure it explains, 2 on a usage error. The commands that build,
//! index and tools, stay in TypeScript: they are handed to `bun src/cli/main.ts` of the package
//! this binary was built in.
mod args;
mod commands;
mod mcp;
mod repo;
mod usage;

use commands::{COMMANDS, Fail};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

/// The commands handed to the TypeScript command line.
const BUILD_COMMANDS: [&str; 2] = ["index", "tools"];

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
        Fail::Failure(message) => Run::err(format!("{} {name}: {message}", repo::PROGRAM), 1),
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

/// The TypeScript command line of the package this binary was built in: the first folder above
/// the binary that holds src/cli/main.ts beside a package.json.
fn typescript_main() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    exe.ancestors().find_map(|dir| {
        let main = dir.join("src").join("cli").join("main.ts");
        (main.is_file() && dir.join("package.json").is_file()).then_some(main)
    })
}

/// Runs a build command with Bun; `None` when there is no TypeScript command line or no Bun.
fn hand_to_bun(args: &[String]) -> Option<u8> {
    let main = typescript_main()?;
    let status = std::process::Command::new("bun")
        .arg(main)
        .args(args)
        .status()
        .ok()?;
    Some(
        status
            .code()
            .map_or(1, |code| u8::try_from(code).unwrap_or(1)),
    )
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
        build if BUILD_COMMANDS.contains(&build) => match hand_to_bun(&args) {
            Some(code) => return ExitCode::from(code),
            None => Run::err(
                format!("{}: no command {build}\n{}", repo::PROGRAM, usage::USAGE),
                2,
            ),
        },
        _ => run_command(name, rest, &cwd),
    };
    write(&run);
    ExitCode::from(run.code)
}
