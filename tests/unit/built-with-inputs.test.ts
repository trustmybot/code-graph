// What a type-based layer records it was built with, beyond the tool and the packages it read
// (CODE_GRAPH.md, "A type-based graph is stale when the tool or the installed packages change";
// trustmybot/tmb#385): Go's settings that select what is loaded; Rust's git dependencies, found in
// Cargo's git checkouts folder by their commit's short id; and the Rust toolchain rust-analyzer sees.
// No test needs a real Go or Rust: the pure parts take their input as text or a folder, and a
// program is stood in for by a small shell script.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { goSettings, goTypeChecker } from "../../src/languages/go/tool.ts";
import { checkoutHeld, gitPackages, registryCrates, rustAnalyzer, rustToolchain } from "../../src/languages/rust/tool.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

const ON_WINDOWS = process.platform === "win32";

let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-built-with-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** Writes an executable shell script to `<scratch>/<name>` and returns its path. */
function script(name: string, lines: string[]): string {
  const file = path.join(scratch, name);
  writeFileSync(file, ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

const found = (program: string) => ({ whose: "user" as const, path: program, version: "fake" });

describe("Go: the settings that select what is loaded", () => {
  test("each recorded setting `go env` reports is one line, sorted by name; others are left out", () => {
    const env = {
      GOOS: "linux",
      GOARCH: "amd64",
      GOAMD64: "v1",
      GOFLAGS: "-tags=integration",
      CGO_ENABLED: "0",
      GOEXPERIMENT: "",
      GOROOT: "/usr/local/go",
      GOGCCFLAGS: "-fPIC -fdebug-prefix-map=/tmp/go-build123=/tmp/go-build",
      GOMOD: "/tmp/code-graph-gotypes-x/repo/go.mod",
      GOCACHE: "/home/a/.cache/go-build",
      GOPROXY: "off",
      GOTELEMETRY: "local",
    };
    expect(goSettings(env)).toEqual([
      "go env CGO_ENABLED: 0",
      "go env GOAMD64: v1",
      "go env GOARCH: amd64",
      "go env GOEXPERIMENT: ",
      "go env GOFLAGS: -tags=integration",
      "go env GOOS: linux",
      "go env GOROOT: /usr/local/go",
    ]);
  });

  test("an empty `go env` gives no line", () => {
    expect(goSettings({})).toEqual([]);
  });

  describe.skipIf(ON_WINDOWS)("the record, with a stand-in `go`", () => {
    // Reports GOOS and GOFLAGS from its environment, as `go env` does, and a GOGCCFLAGS naming a
    // folder that changes at each run.
    const fakeGo = () =>
      script("go", [
        'if [ "$1" = env ] && [ "$2" = -json ]; then',
        '  printf \'{"GOOS":"%s","GOARCH":"arm64","GOFLAGS":"%s","GOTOOLCHAIN":"%s","GOGCCFLAGS":"-fdebug-prefix-map=/tmp/go-build%s=/tmp/go-build","GOMODCACHE":"/nowhere"}\\n\' "${GOOS:-linux}" "$GOFLAGS" "$GOTOOLCHAIN" "$$"',
        "  exit 0",
        "fi",
        'if [ "$1" = env ] && [ "$2" = GOMODCACHE ]; then echo /nowhere; exit 0; fi',
        "exit 1",
      ]);
    const record = (go: string) => goTypeChecker.builtWith(scratch, [], found(go)).packages;

    test("two runs with nothing changed give the same record, a per-run path left out", () => {
      const go = fakeGo();
      const first = record(go);
      expect(first).toBe(record(go));
      expect(first).not.toContain("GOGCCFLAGS");
      expect(first.split("\n")).toEqual(["module cache: /nowhere", "go env GOARCH: arm64", "go env GOFLAGS: ", "go env GOOS: linux", "go env GOTOOLCHAIN: local"]);
    });

    test("a change to GOFLAGS or to GOOS makes the record differ", () => {
      const go = fakeGo();
      const before = record(go);
      setEnv("GOFLAGS", "-tags=integration");
      const withFlags = record(go);
      expect(withFlags).not.toBe(before);
      expect(withFlags).toContain("go env GOFLAGS: -tags=integration");
      setEnv("GOOS", "windows");
      const withOs = record(go);
      expect(withOs).not.toBe(withFlags);
      expect(withOs).toContain("go env GOOS: windows");
    });

    test("a `go` that does not report its settings is one line", () => {
      const go = script("go", ["exit 1"]);
      expect(record(go).split("\n")).toEqual(["module cache: none", "go env: none"]);
    });
  });
});

describe("Rust: git dependencies in Cargo.lock", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const LOCK = [
    "version = 4",
    "",
    "[[package]]",
    'name = "faraway"',
    'version = "1.0.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    'checksum = "0000000000000000000000000000000000000000000000000000000000000000"',
    "",
    "[[package]]",
    'name = "grafted"',
    'version = "0.2.0"',
    `source = "git+https://example.test/grafted.git?branch=main#${COMMIT}"`,
    "",
    "[[package]]",
    'name = "unpinned"',
    'version = "0.1.0"',
    'source = "git+https://example.test/unpinned.git"',
    "",
    "[[package]]",
    'name = "orchard"',
    'version = "0.1.0"',
    'dependencies = ["faraway", "grafted"]',
    "",
  ].join("\n");

  test("the packages a Cargo.lock resolves from git, with their commits; a registry crate is not one", () => {
    expect(gitPackages([LOCK])).toEqual([`git:grafted-0.2.0#${COMMIT}`]);
    expect(registryCrates([LOCK])).toEqual(["faraway-1.0.0"]);
  });

  test("no Cargo.lock, no git package", () => {
    expect(gitPackages([])).toEqual([]);
  });

  test("a commit is held when a checkout folder of any repository is named by a prefix of it", () => {
    expect(checkoutHeld(scratch, COMMIT)).toBe(false);
    mkdirSync(path.join(scratch, "git", "checkouts", "grafted-1a2b3c4d5e6f7a8b", "fedcba9"), { recursive: true });
    expect(checkoutHeld(scratch, COMMIT)).toBe(false);
    mkdirSync(path.join(scratch, "git", "checkouts", "grafted-1a2b3c4d5e6f7a8b", COMMIT.slice(0, 7)), { recursive: true });
    expect(checkoutHeld(scratch, COMMIT)).toBe(true);
  });

  test("the record says held or not held for a git package, and a registry crate's line is unchanged", () => {
    setEnv("CARGO_HOME", scratch);
    setEnv("RUSTC", path.join(scratch, "no-rustc"));
    const places = [...registryCrates([LOCK]), ...gitPackages([LOCK])].sort();
    const lines = () => rustAnalyzer.builtWith(scratch, places, found("rust-analyzer")).packages.split("\n");
    const registry = path.join(scratch, "registry", "src");
    expect(lines()).toEqual([`registry: ${registry}`, "faraway-1.0.0: not held", `git:grafted-0.2.0#${COMMIT}: not held`, "toolchain: none"]);
    mkdirSync(path.join(scratch, "git", "checkouts", "grafted-1a2b3c4d5e6f7a8b", COMMIT.slice(0, 7)), { recursive: true });
    mkdirSync(path.join(registry, "index.crates.io-0000000000000000", "faraway-1.0.0"), { recursive: true });
    expect(lines()).toEqual([`registry: ${registry}`, "faraway-1.0.0: held", `git:grafted-0.2.0#${COMMIT}: held`, "toolchain: none"]);
  });
});

describe("Rust: the toolchain rust-analyzer sees", () => {
  test("no rustc: one line", () => {
    setEnv("RUSTC", path.join(scratch, "no-rustc"));
    expect(rustToolchain()).toEqual(["toolchain: none"]);
  });

  describe.skipIf(ON_WINDOWS)("with a stand-in rustc", () => {
    test("its version, its sysroot, and whether the standard library's sources are there", () => {
      const sysroot = path.join(scratch, "sysroot");
      const rustc = script("rustc", [
        'if [ "$1" = --version ]; then echo "rustc 1.92.0 (fake 2025-12-08)"; exit 0; fi',
        `if [ "$1" = --print ] && [ "$2" = sysroot ]; then echo "${sysroot}"; exit 0; fi`,
        "exit 1",
      ]);
      setEnv("RUSTC", rustc);
      expect(rustToolchain()).toEqual(["toolchain: rustc 1.92.0 (fake 2025-12-08)", `sysroot: ${sysroot}`, "standard library sources: not held"]);
      mkdirSync(path.join(sysroot, "lib", "rustlib", "src", "rust", "library"), { recursive: true });
      expect(rustToolchain()).toEqual(["toolchain: rustc 1.92.0 (fake 2025-12-08)", `sysroot: ${sysroot}`, "standard library sources: held"]);
    });

    test("it is asked from the temporary folder, where no rust-toolchain file of the commit is", () => {
      const rustc = script("rustc", ['if [ "$1" = --version ]; then echo "rustc in $(pwd -P)"; exit 0; fi', "exit 1"]);
      setEnv("RUSTC", rustc);
      expect(rustToolchain()).toEqual([`toolchain: rustc in ${realpathSync(tmpdir())}`, "sysroot: none"]);
    });
  });
});
