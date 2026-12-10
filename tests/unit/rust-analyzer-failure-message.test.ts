// The failure line runRustAnalyzer writes when rust-analyzer fails (trustmybot/tmb#712): a panic's
// header and message, not a backtrace frame; else the last `Error:` line and its `Caused by:` chain;
// otherwise stderr's last line, or the exit status; and, with no Rust toolchain, a hint to install it.
// rust-analyzer is a fake: a shell script that prints to stderr and exits as told.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runRustAnalyzer } from "../../src/languages/rust/tool.ts";

setDefaultTimeout(30_000);

const CARGO_TOML = ["[package]", 'name = "grove"', 'version = "0.1.0"', 'edition = "2021"', ""].join("\n");

const PANIC = [
  "thread 'main' panicked at crates/hir-ty/src/infer.rs:120:9:",
  "assertion failed: ty.is_known()",
  "stack backtrace:",
  "   0: rust_begin_unwind",
  "   1: core::panicking::panic_fmt",
  "   8: __pthread_exit",
].join("\n");

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-fake-ra-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A fake rust-analyzer: `scip` prints `scip.stderr` and exits `scip.exit`; `diagnostics` likewise. On a 0 exit `scip` writes an empty index. */
function fake(scip: { stderr: string; exit: number }, diagnostics: { stderr: string; exit: number } = { stderr: "", exit: 0 }): string {
  const stderrOf = (name: string, text: string) => {
    if (text === "") return "";
    const file = path.join(dir, `${name}.txt`);
    writeFileSync(file, `${text}\n`);
    return `cat '${file}' >&2`;
  };
  const program = path.join(dir, "rust-analyzer");
  writeFileSync(
    program,
    [
      "#!/bin/sh",
      'if [ "$1" = "scip" ]; then',
      `  ${stderrOf("scip", scip.stderr) || ":"}`,
      `  if [ ${scip.exit} -eq 0 ]; then : > "$4"; fi`,
      `  exit ${scip.exit}`,
      "fi",
      `${stderrOf("diagnostics", diagnostics.stderr) || ":"}`,
      `exit ${diagnostics.exit}`,
      "",
    ].join("\n"),
  );
  chmodSync(program, 0o755);
  return program;
}

/** What rustToolchain says on a machine with Rust. */
const RUST_PRESENT = ["toolchain: rustc 1.100.0 (abcdef012 2026-10-01)", "sysroot: /home/u/.rustup/toolchains/1.100.0", "standard library sources: held"];

const run = (program: string, toolchain: () => string[] = () => RUST_PRESENT) =>
  runRustAnalyzer({ files: new Map([["src/lib.rs", "pub fn f() {}\n"]]), configs: new Map(), read: (file) => (file === "Cargo.toml" ? CARGO_TOML : undefined) }, program, toolchain);

/** The reporter's stderr on #712: no cargo on PATH, so `cargo metadata` cannot run. */
const NO_CARGO = [
  "loading workspace",
  "Error: Failed to load the project at /w/sql/parser/Cargo.toml",
  "",
  "Caused by:",
  "    0: Failed to read Cargo metadata from Cargo.toml file /w/sql/parser/Cargo.toml, None",
  '    1: Failed to run `cd "/w/sql/parser" && "cargo" "metadata" "--format-version" "1"`',
  "    2: No such file or directory (os error 2)",
].join("\n");

const HINT = "; cargo and rustc were not found, so rust-analyzer cannot load the crate: install Rust (https://rustup.rs) and index again";

describe("runRustAnalyzer's failure line", () => {
  test("a scip panic gives the panicked-at line and its message, and no backtrace frame", () => {
    const out = run(fake({ stderr: PANIC, exit: 101 }));
    expect(out.failed).toEqual([".: `rust-analyzer scip` failed (thread 'main' panicked at crates/hir-ty/src/infer.rs:120:9: assertion failed: ty.is_known())"]);
  });

  test("the panic message stops at the RUST_BACKTRACE note", () => {
    const stderr = ["some log line", "thread 'main' panicked at src/x.rs:1:2:", "boom", "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace"].join("\n");
    const out = run(fake({ stderr, exit: 101 }));
    expect(out.failed).toEqual([".: `rust-analyzer scip` failed (thread 'main' panicked at src/x.rs:1:2: boom)"]);
  });

  test("an old-style panic, message on the header line, is that line", () => {
    const stderr = ["thread 'main' panicked at 'boom', src/x.rs:1:2", "stack backtrace:", "   0: f"].join("\n");
    const out = run(fake({ stderr, exit: 101 }));
    expect(out.failed).toEqual([".: `rust-analyzer scip` failed (thread 'main' panicked at 'boom', src/x.rs:1:2)"]);
  });

  test("a long panic message is capped", () => {
    const stderr = ["thread 'main' panicked at src/x.rs:1:2:", "x".repeat(2000)].join("\n");
    const [line] = run(fake({ stderr, exit: 101 })).failed;
    expect(line!.length).toBeLessThan(600);
    expect(line).toContain("thread 'main' panicked at src/x.rs:1:2: xxx");
  });

  test("stderr with no panic gives its last non-empty line", () => {
    const out = run(fake({ stderr: "loading workspace\nerror: failed to load manifest\n\n", exit: 1 }));
    expect(out.failed).toEqual([".: `rust-analyzer scip` failed (error: failed to load manifest)"]);
  });

  test("empty stderr gives the exit status", () => {
    const out = run(fake({ stderr: "", exit: 101 }));
    expect(out.failed).toEqual([".: `rust-analyzer scip` failed (no output, exit status 101)"]);
  });

  test("empty stderr and a signal gives the signal", () => {
    const program = path.join(dir, "rust-analyzer");
    writeFileSync(program, "#!/bin/sh\nkill -ABRT $$\n");
    chmodSync(program, 0o755);
    const out = run(program);
    expect(out.failed).toEqual([".: `rust-analyzer scip` failed (no output, signal SIGABRT)"]);
  });

  test("the diagnostics failure line keeps the panic the same way", () => {
    const out = run(fake({ stderr: "", exit: 0 }, { stderr: PANIC, exit: 101 }));
    expect(out.workspaces).toEqual([]);
    expect(out.failed).toEqual([".: `rust-analyzer diagnostics` failed (thread 'main' panicked at crates/hir-ty/src/infer.rs:120:9: assertion failed: ty.is_known())"]);
  });

  test("the diagnostics failure line with no panic gives stderr's last line", () => {
    const out = run(fake({ stderr: "", exit: 0 }, { stderr: "first\nlast", exit: 1 }));
    expect(out.failed).toEqual([".: `rust-analyzer diagnostics` failed (last)"]);
  });

  test("an Error: line gives it and its Caused by chain, not only the chain's last line", () => {
    const [line] = run(fake({ stderr: NO_CARGO, exit: 1 })).failed;
    expect(line).toStartWith(".: `rust-analyzer scip` failed (Error: Failed to load the project at /w/sql/parser/Cargo.toml Caused by: 0: Failed to read Cargo metadata");
    expect(line).toEndWith("2: No such file or directory (os error 2))");
  });

  test("the last Error: line is the one kept", () => {
    const stderr = ["Error: first", "Error: second", "Caused by:", "boom"].join("\n");
    expect(run(fake({ stderr, exit: 1 })).failed).toEqual([".: `rust-analyzer scip` failed (Error: second Caused by: boom)"]);
  });

  test("a long Error: chain is capped", () => {
    const stderr = ["Error: x", "Caused by:", "y".repeat(2000)].join("\n");
    const [line] = run(fake({ stderr, exit: 1 })).failed;
    expect(line!.length).toBeLessThan(600);
    expect(line).toEndWith("…)");
  });

  test("a panic wins over an Error: line", () => {
    const stderr = ["Error: Failed to load the project", "Caused by:", "    0: nope", PANIC].join("\n");
    expect(run(fake({ stderr, exit: 101 })).failed).toEqual([".: `rust-analyzer scip` failed (thread 'main' panicked at crates/hir-ty/src/infer.rs:120:9: assertion failed: ty.is_known())"]);
  });

  test("with no Rust toolchain the failure line ends with the install hint", () => {
    let probes = 0;
    const out = run(fake({ stderr: NO_CARGO, exit: 1 }), () => {
      probes++;
      return ["toolchain: none"];
    });
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0]).toContain("Error: Failed to load the project");
    expect(out.failed[0]).toEndWith(`No such file or directory (os error 2)${HINT})`);
    expect(probes).toBe(1);
  });

  test("the diagnostics failure line gets the hint too", () => {
    const out = run(fake({ stderr: "", exit: 0 }, { stderr: "first\nlast", exit: 1 }), () => ["toolchain: none"]);
    expect(out.failed).toEqual([`.: \`rust-analyzer diagnostics\` failed (last${HINT})`]);
  });

  test("with a Rust toolchain there is no hint", () => {
    const out = run(fake({ stderr: NO_CARGO, exit: 1 }));
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0]).not.toContain("rustup.rs");
    expect(out.failed[0]).toEndWith("No such file or directory (os error 2))");
  });

  test("a run that does not fail never asks for the toolchain", () => {
    const program = path.join(dir, "rust-analyzer");
    writeFileSync(program, ['#!/bin/sh', 'if [ "$1" = "scip" ]; then : > "$4"; exit 0; fi', "echo 'diagnostic scan complete'", "exit 0", ""].join("\n"));
    chmodSync(program, 0o755);
    let probes = 0;
    const out = run(program, () => {
      probes++;
      return ["toolchain: none"];
    });
    expect(out.failed).toEqual([]);
    expect(probes).toBe(0);
  });
});
