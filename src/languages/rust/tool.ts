// Type-based resolution for Rust (trustmybot/tmb#354): rust-analyzer makes the edges of the graph's
// calls. It asks rust-analyzer; it does not imitate it. Its `scip` command writes, for every name of
// the repo's code it resolves, the symbol the name refers to and where that symbol is defined, and
// its `diagnostics` command the errors it reports. For each call the built-in parser found, the
// symbol rust-analyzer gives at the call's name is:
// - resolved, when it is defined in the repo, at one place, and that place is one node of the graph:
//   in the same file, of the same name, its lines holding the definition; when two hold it, the one
//   that starts on its line. An enum's variant resolves to its enum, and a tuple struct's name is the
//   struct, so a construction resolves to its type;
// - external, when it belongs to no package of the repo: the standard library, or a dependency;
// - unresolved, otherwise: no symbol, a local, a symbol defined at two places, a definition that is
//   no node, a call rust-analyzer reports an error in, or a file it does not load (one `cfg` leaves
//   out, or one of no Cargo package). Each states the reason rust-analyzer's facts give (README.md,
//   "Why a call is unresolved").
//
// It runs no code of the repo and downloads nothing. The repo's `.rs` files and Cargo's manifests
// are read from the commit into a scratch folder; Cargo runs offline, so a dependency that is not on
// disk is not loaded, and a call into it is unresolved. No build script and no proc macro runs: what
// rust-analyzer cannot know without them is unresolved.
//
// A name written as a call in a macro's input, the name then a group in parentheses, is no call
// the parser can prove: the macro may make a call of it, or a pattern, or text. It is a call when
// the symbol rust-analyzer gives at it is a function or a method (a SCIP method descriptor), and it
// is then answered as above; any other name there is dropped. A tuple struct or a variant is
// written the same way in a pattern as in a construction, so neither is answered as a call there.
// The copy of rust-analyzer is the one the find order finds (tool-copy.ts); with none, type-based resolution for
// Rust cannot run, and name-based resolution makes the edges.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Node, Parser } from "web-tree-sitter";
import type { BuiltWith, LanguageTool, ToolAnswer, ToolInput, ToolRelease, UnresolvedReason } from "../contract.ts";
import { foldersOf } from "../kit.ts";
import { atLeast, versionNumbers } from "../tool-kit.ts";
import { isNameToken } from "./keywords.ts";
import { ENCODING, isBuiltinDerive, isFreeFunction, isFunction, isLocal, KIND_ENUM_MEMBER, ownerOfType, VALUE_KINDS, packageOf, readScip, ROLE_DEFINITION, type ScipDocument, traitImplMethod, traitImplMethodDescriptor } from "./scip.ts";

/** The program type-based resolution for Rust runs, as the find order names it (CODE_GRAPH.md, "Where a language's tool comes from"). */
export const RUST_ANALYZER = "rust-analyzer";

/** Cargo's files that lay a package out (The Cargo Book, "The Manifest Format", "Cargo.toml vs Cargo.lock"). */
export const MANIFESTS = ["Cargo.toml", "Cargo.lock"] as const;

/**
 * The environment rust-analyzer runs in: Cargo downloads nothing (CARGO_NET_OFFLINE, The Cargo
 * Book, "Environment variables"), and rustup installs no toolchain (RUSTUP_AUTO_INSTALL).
 */
export const TOOL_ENV = { CARGO_NET_OFFLINE: "true", RUSTUP_AUTO_INSTALL: "0" } as const;

/**
 * rust-analyzer's settings for `scip`. That command asks Cargo for the build scripts' output
 * whatever `cargo.buildScripts.enable` says, so the command it runs for that output is replaced by
 * one that prints none, rust-analyzer's own `--version`: no build script is compiled or run. No proc
 * macro is expanded.
 */
export const scipSettings = (program: string) =>
  ({
    cargo: { buildScripts: { enable: false, overrideCommand: [program, "--version"] } },
    procMacro: { enable: false },
  }) as const;

/** The same, for `diagnostics`, which takes them as flags. */
export const DIAGNOSTICS_FLAGS = ["--disable-build-scripts", "--disable-proc-macros"] as const;

/** The longest a command's output may be. */
const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

const EXTERNAL: ToolAnswer = { state: "external" };

/** The may edge rule of dispatch to an implementation's method (CODE_GRAPH.md, "The first may edges are dispatch to an override"). */
export const OVERRIDE_RULE = "override";

/** An error `rust-analyzer diagnostics` prints: its file, and its range as 0-based lines and UTF-8 columns. */
const ERROR_LINE = /^at crate .*?, file (.+?): Error .*? from LineCol \{ line: (\d+), col: (\d+) \} to LineCol \{ line: (\d+), col: (\d+) \}/;

/** An error rust-analyzer reports: its file from the repo's root, and its range in UTF-16 offsets. */
export type ReportedError = { file: string; start: number; end: number };

/** What rust-analyzer gives for the repo. */
export type RustAnalyzerOutput = {
  /** Each Cargo workspace's folder, from the repo's root ("." for the root), with its SCIP documents. */
  workspaces: { root: string; documents: ScipDocument[] }[];
  errors: ReportedError[];
  /** A workspace rust-analyzer could not index, with why. */
  failed: string[];
  /** The folder of each workspace rust-analyzer could not index, from the repo's root ("." for the root). */
  unindexed: string[];
};

/**
 * The lowest rust-analyzer code-graph supports: the first that prints each error in the form ERROR_LINE
 * reads ("Improve `rust-analyzer diagnostics`", rust-lang/rust-analyzer 27897e48, 2025-09-14).
 * rustup's copy names the Rust toolchain it came with, the first being Rust 1.92.0; a release of
 * rust-analyzer's own names the day of the commit it was built from.
 */
export const LOWEST_TOOLCHAIN = "1.92.0";
export const LOWEST_COMMIT_DAY = "2025-09-14";

/** `rust-analyzer --version`: `rust-analyzer <version> (<commit> <day>)`. */
const VERSION_LINE = /^rust-analyzer (\d+(?:\.\d+)*)\S* \(\S+ (\d{4}-\d{2}-\d{2})\)/;

/**
 * Whether a report is at or above the lowest rust-analyzer code-graph supports: a toolchain's version
 * from 1 on is rustup's copy, compared with LOWEST_TOOLCHAIN; one below 1 is a release of
 * rust-analyzer's own, compared by its commit's day.
 */
export function supportedRustAnalyzer(report: string): boolean {
  const match = VERSION_LINE.exec(report.trim());
  if (match === null) return false;
  const version = versionNumbers(match[1]!);
  return (version[0] ?? 0) >= 1 ? atLeast(version, versionNumbers(LOWEST_TOOLCHAIN)) : match[2]! >= LOWEST_COMMIT_DAY;
}

/**
 * The rust-analyzer code-graph installs when a machine has none it supports: a release of rust-analyzer's
 * own, from its release page, built on or after LOWEST_COMMIT_DAY. Each asset is the program,
 * gzipped, except on Windows, where it is a zip holding `rust-analyzer.exe`. The project publishes
 * no checksum file; each sha256 is of the asset as its release page serves it.
 */
export const RUST_ANALYZER_RELEASE = "2026-11-09";
const RELEASE_PAGE = "https://github.com/rust-lang/rust-analyzer/releases";
const asset = (target: string, ending: "gz" | "zip"): string => `${RELEASE_PAGE}/download/${RUST_ANALYZER_RELEASE}/rust-analyzer-${target}.${ending}`;
const GZIP = { format: "gzip" } as const;
const WINDOWS_ZIP = { format: "zip", from: "", to: "bin/" } as const;
export const RUST_ANALYZER_PIN: ToolRelease = {
  version: RUST_ANALYZER_RELEASE,
  page: RELEASE_PAGE,
  assets: {
    "darwin-arm64": { url: asset("aarch64-apple-darwin", "gz"), sha256: "e43a65008f8f4291320f33c0545dd577ad7623a7407b584a27155833d3722dfb", archive: GZIP },
    "darwin-x64": { url: asset("x86_64-apple-darwin", "gz"), sha256: "abf410a54e33e9f8b2d37f76dde8884db86a030d6a9cc70c0e3f87a77c084c5c", archive: GZIP },
    "linux-x64": { url: asset("x86_64-unknown-linux-gnu", "gz"), sha256: "8c039b25cb338b3970c731646677a4c9d4e9dd7a92c9ab9ae459c71467fbf4a9", archive: GZIP },
    "linux-arm64": { url: asset("aarch64-unknown-linux-gnu", "gz"), sha256: "813ca3cec78ac6dab99c7bc9d51e63578f6d401b994ecf29cc0dcad86f9b2cd4", archive: GZIP },
    "win32-x64": { url: asset("x86_64-pc-windows-msvc", "zip"), sha256: "973ab11e84955a7f8e3cf01ccd98a33f3ecbd6d4a14bf59bb164aa9e831c6fef", archive: WINDOWS_ZIP },
    "win32-arm64": { url: asset("aarch64-pc-windows-msvc", "zip"), sha256: "ca0770b76d3881642221d0437f7535e324f22a9499bcd00bbebeb0228617249e", archive: WINDOWS_ZIP },
  },
};

/** Cargo's home, where it keeps the crates it fetched: `$CARGO_HOME`, else `~/.cargo` (The Cargo Book, "Cargo Home"). */
function cargoHome(): string {
  const set = process.env.CARGO_HOME?.trim();
  return set ? path.resolve(set) : path.join(homedir(), ".cargo");
}

/** Where Cargo unpacks a registry's crates, one folder per registry: `<CARGO_HOME>/registry/src/<registry>/<name>-<version>`. */
const REGISTRY_SOURCES = ["registry", "src"] as const;

/**
 * The crates the repo's Cargo.lock files resolve from a registry, as Cargo names their unpacked
 * folders: `<name>-<version>`. A package of the repo itself, or one from a path, has no `source`;
 * one from git is not in the registry (The Cargo Book, "Cargo.toml vs Cargo.lock").
 */
export function registryCrates(locks: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const text of locks) {
    for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
      const field = (key: string) => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m").exec(block)?.[1];
      const name = field("name");
      const version = field("version");
      const source = field("source");
      if (name === undefined || version === undefined || source === undefined) continue;
      if (source.startsWith("registry+") || source.startsWith("sparse+")) out.add(`${name}-${version}`);
    }
  }
  return [...out].sort();
}

/** How a git package is named among the places the tool read: `git:<name>-<version>#<commit>`. A registry crate's name holds no `:`. */
const GIT_PLACE = "git:";

/**
 * The packages the repo's Cargo.lock files resolve from git, as places the tool read:
 * `git:<name>-<version>#<commit>`, the commit being the one Cargo.lock pins after `#` in
 * `source = "git+<url>[?<ref>]#<commit>"` (The Cargo Book, "Cargo.toml vs Cargo.lock"). A source
 * with no commit names none, so names no package.
 */
export function gitPackages(locks: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const text of locks) {
    for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
      const field = (key: string) => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m").exec(block)?.[1];
      const name = field("name");
      const version = field("version");
      const source = field("source");
      if (name === undefined || version === undefined || source === undefined || !source.startsWith("git+")) continue;
      const commit = source.slice(source.lastIndexOf("#") + 1);
      if (!source.includes("#") || commit === "") continue;
      out.add(`${GIT_PLACE}${name}-${version}#${commit}`);
    }
  }
  return [...out].sort();
}

/**
 * Where Cargo checks out a git dependency's commits: `<CARGO_HOME>/git/checkouts`, one folder per
 * repository, and in it one folder per commit checked out (The Cargo Book, "Cargo Home": "the
 * required commit of the repo is checked out from the bare repo inside `git/db` into this
 * directory ... Multiple checkouts of different commits of the same repo are possible"). The
 * repository's folder is named by a hash of its URL, which is not worked out again here; the
 * commit's folder by its short id, a prefix of the commit.
 */
const GIT_CHECKOUTS = ["git", "checkouts"] as const;

/** Whether Cargo's git checkouts folder holds the commit: a folder of any repository there whose name is a prefix of the commit. */
export function checkoutHeld(home: string, commit: string): boolean {
  const checkouts = path.join(home, ...GIT_CHECKOUTS);
  let repos: string[];
  try {
    repos = readdirSync(checkouts);
  } catch {
    return false;
  }
  return repos.some((repo) => {
    try {
      return readdirSync(path.join(checkouts, repo)).some((short) => short !== "" && commit.startsWith(short));
    } catch {
      return false;
    }
  });
}

/**
 * The `rustc` rust-analyzer finds to discover the sysroot: `$RUSTC`, else the first `rustc` on
 * PATH, else `<CARGO_HOME>/bin/rustc`, else the bare name (rust-analyzer, crates/toolchain,
 * `Tool::path`, used by crates/project-model's `discover_sysroot_dir`).
 */
function rustcProgram(): string {
  const set = process.env.RUSTC;
  if (set !== undefined && set !== "") return set;
  const names = process.platform === "win32" ? ["rustc.exe", "rustc"] : ["rustc"];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const name of names) if (dir !== "" && existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  for (const name of names) {
    const inHome = path.join(cargoHome(), "bin", name);
    if (existsSync(inHome)) return inHome;
  }
  return "rustc";
}

/**
 * The toolchain rust-analyzer's run sees, as lines: `rustc --version`, `rustc --print sysroot`, and
 * whether the sysroot holds the standard library's sources, where rust-analyzer looks for them
 * (`<sysroot>/lib/rustlib/src/rust/library`, crates/project-model, sysroot.rs). runRustAnalyzer
 * runs in a fresh folder under the temporary folder, with no rust-toolchain file of the commit
 * (writeRepo writes only `.rs` files and Cargo's manifests), and with TOOL_ENV over the user's
 * environment; so `rustc` is asked from the temporary folder, with the same environment, and rustup
 * picks the toolchain as it would there. No rustc: one line, `toolchain: none`.
 */
export function rustToolchain(): string[] {
  const options = { cwd: realpathSync(tmpdir()), encoding: "utf8" as const, env: { ...process.env, ...TOOL_ENV } };
  const program = rustcProgram();
  const version = spawnSync(program, ["--version"], options);
  if (version.error !== undefined || version.status !== 0 || version.stdout.trim() === "") return ["toolchain: none"];
  const lines = [`toolchain: ${version.stdout.trim()}`];
  const sysroot = spawnSync(program, ["--print", "sysroot"], options);
  const root = sysroot.error === undefined && sysroot.status === 0 ? sysroot.stdout.trim() : "";
  if (root === "") return [...lines, "sysroot: none"];
  const sources = existsSync(path.join(root, "lib", "rustlib", "src", "rust", "library"));
  return [...lines, `sysroot: ${root}`, `standard library sources: ${sources ? "held" : "not held"}`];
}

/** The text of each Cargo.lock in a folder that holds Rust code or is above one. */
function locksOf(input: Pick<ToolInput, "files" | "configs" | "read">): string[] {
  const out: string[] = [];
  for (const dir of foldersOf(input.files.keys())) {
    const rel = inFolder(dir, "Cargo.lock");
    const text = input.configs.get(rel) ?? input.read(rel);
    if (text !== undefined) out.push(text);
  }
  return out;
}

/** The repo's path of a folder's file, "." being the root. */
const inFolder = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);

/**
 * The folders rust-analyzer is run in: each that holds a Cargo.toml with none in a folder above it.
 * Cargo finds a package's workspace by looking up from it (The Cargo Book, "Workspaces"), so a
 * workspace's members are below its root.
 */
function workspaceRoots(manifests: ReadonlySet<string>): string[] {
  const roots: string[] = [];
  for (const dir of [...manifests].sort()) {
    let above = false;
    for (let d = dir; d !== "." && !above; ) {
      d = path.posix.dirname(d);
      above = manifests.has(d);
    }
    if (!above) roots.push(dir);
  }
  return roots;
}

/** Offsets of each line's start, in UTF-16 code units. */
function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

/** The UTF-16 offset of a line's character, counted in the given encoding. */
function offsetOf(text: string, starts: readonly number[], line: number, column: number, encoding: number): number {
  const start = starts[line] ?? text.length;
  if (encoding === ENCODING.utf16) return start + column;
  let i = start;
  for (let bytes = 0; bytes < column && i < text.length; ) {
    const code = text.codePointAt(i)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    i += code < 0x10000 ? 1 : 2;
  }
  return i;
}

/** A line and its character, in the given encoding, of a UTF-16 offset. */
function placeOf(text: string, starts: readonly number[], pos: number, encoding: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  const start = starts[lo]!;
  if (encoding === ENCODING.utf16) return { line: lo, column: pos - start };
  return { line: lo, column: Buffer.byteLength(text.slice(start, pos), "utf8") };
}

/** Writes the repo's `.rs` files and Cargo's manifests to `repo`; returns the folders that hold a Cargo.toml. */
function writeRepo(input: Pick<ToolInput, "files" | "configs" | "read">, repo: string): Set<string> {
  const write = (rel: string, text: string) => {
    const file = path.join(repo, ...rel.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  for (const [rel, text] of input.files) if (rel.endsWith(".rs")) write(rel, text);
  const manifests = new Set<string>();
  for (const dir of foldersOf(input.files.keys())) {
    for (const name of MANIFESTS) {
      const rel = inFolder(dir, name);
      const text = input.configs.get(rel) ?? input.read(rel);
      if (text === undefined) continue;
      write(rel, text);
      if (name === "Cargo.toml") manifests.add(dir);
    }
  }
  return manifests;
}

/** The errors `rust-analyzer diagnostics` prints for the workspace at `dir`, in the files of the repo at `repo`. */
function readErrors(stdout: string, repo: string, files: ReadonlyMap<string, string>): ReportedError[] {
  const out: ReportedError[] = [];
  for (const line of stdout.split("\n")) {
    const m = ERROR_LINE.exec(line);
    if (m === null) continue;
    const rel = path.relative(repo, m[1]!).split(path.sep).join("/");
    const text = files.get(rel);
    if (text === undefined) continue;
    const starts = lineStarts(text);
    out.push({ file: rel, start: offsetOf(text, starts, Number(m[2]), Number(m[3]), ENCODING.utf8), end: offsetOf(text, starts, Number(m[4]), Number(m[5]), ENCODING.utf8) });
  }
  return out;
}

/** A Rust panic's first line: `thread '<name>' panicked at <file>:<line>:<col>:`, or before Rust 1.73 `… panicked at '<message>', <file>:…`. */
const PANIC_HEADER = /^\s*thread '[^']*' panicked at /;
/** Where a panic's message ends: its backtrace, or the note that offers one. */
const PANIC_END = /^\s*(stack backtrace:|\d+:\s|note: run with `RUST_BACKTRACE=)/;
/** The longest a failure's reason may be: a panic message can run to many lines. */
const MAX_REASON_CHARS = 500;

/** A failure's reason cut to MAX_REASON_CHARS. */
function capped(reason: string): string {
  return reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS - 1)}…` : reason;
}

/** Said after a failure's reason when no Rust toolchain is found: rust-analyzer loads a crate through `cargo metadata`. */
const NO_TOOLCHAIN_HINT = "; cargo and rustc were not found, so rust-analyzer cannot load the crate: install Rust (https://rustup.rs) and index again";

/**
 * Why a run of rust-analyzer failed, from its stderr (trustmybot/tmb#712): a panic's header and
 * message, as its last lines are a backtrace's frames; else the last `Error:` line and its
 * `Caused by:` chain (anyhow's format), whose last line alone hides the cause; else stderr's last
 * non-empty line; with no stderr, the exit status or the signal.
 */
function failureReason(run: { stderr: string; status: number | null; signal: NodeJS.Signals | null }): string {
  const lines = run.stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const header = lines.findIndex((line) => PANIC_HEADER.test(line));
  if (header !== -1) {
    const message: string[] = [];
    for (const line of lines.slice(header + 1)) {
      if (PANIC_END.test(line)) break;
      message.push(line);
    }
    return capped([lines[header]!, ...message].join(" "));
  }
  const error = lines.findLastIndex((line) => line.startsWith("Error:"));
  if (error !== -1) return capped(lines.slice(error).join(" "));
  if (lines.length > 0) return lines.at(-1)!;
  return run.signal !== null ? `no output, signal ${run.signal}` : `no output, exit status ${run.status}`;
}

/**
 * Runs rust-analyzer on the repo's files at the commit, written to a scratch folder with Cargo's
 * manifests: `scip` and `diagnostics` in each workspace's folder. When a run fails, `toolchain`
 * (rustToolchain, asked at most once) tells whether to add that no Rust toolchain was found.
 */
export function runRustAnalyzer(
  input: Pick<ToolInput, "files" | "configs" | "read">,
  program: string = RUST_ANALYZER,
  toolchain: () => string[] = rustToolchain,
): RustAnalyzerOutput {
  let hint: string | undefined;
  const hintOnFailure = () => (hint ??= toolchain().includes("toolchain: none") ? NO_TOOLCHAIN_HINT : "");
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-rust-analyzer-")));
  try {
    const repo = path.join(scratch, "repo");
    mkdirSync(repo);
    const roots = workspaceRoots(writeRepo(input, repo));
    const settings = path.join(scratch, "settings.json");
    writeFileSync(settings, JSON.stringify(scipSettings(program)));
    // Cargo's own output folder is in scratch too, though nothing is built.
    const env = { ...process.env, ...TOOL_ENV, CARGO_TARGET_DIR: path.join(scratch, "target") };
    const out: RustAnalyzerOutput = { workspaces: [], errors: [], failed: [], unindexed: [] };
    roots.forEach((root, i) => {
      const cwd = root === "." ? repo : path.join(repo, ...root.split("/"));
      const index = path.join(scratch, `index-${i}.scip`);
      const scip = spawnSync(program, ["scip", ".", "--output", index, "--config-path", settings], { cwd, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES, env });
      if (scip.error !== undefined || scip.status !== 0) {
        out.unindexed.push(root);
        out.failed.push(`${root}: \`rust-analyzer scip\` failed (${scip.error?.message ?? failureReason(scip)}${hintOnFailure()})`);
        return;
      }
      out.workspaces.push({ root, documents: readScip(new Uint8Array(readFileSync(index))) });
      // It exits with an error when it reports one; its report ends with this line.
      const diagnostics = spawnSync(program, ["diagnostics", ".", ...DIAGNOSTICS_FLAGS], { cwd, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES, env });
      if (diagnostics.error !== undefined || !diagnostics.stdout.includes("diagnostic scan complete")) {
        // Without its errors, no answer in this workspace stands.
        out.workspaces.pop();
        out.unindexed.push(root);
        out.failed.push(`${root}: \`rust-analyzer diagnostics\` failed (${diagnostics.error?.message ?? failureReason(diagnostics)}${hintOnFailure()})`);
        return;
      }
      out.errors.push(...readErrors(diagnostics.stdout, repo, input.files));
    });
    return out;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The name an identifier is: a raw identifier, `r#fn`, is the name `fn` (The Rust Reference, "Identifiers"). */
export const identifierName = (identifier: string): string => identifier.replace(/^r#/, "");

/**
 * Where a symbol is defined in the repo: its file, the line of its name (1-based), its name, and
 * whether rust-analyzer gives it a kind that holds a value (VALUE_KINDS): a field, a constant or a static.
 */
export type Definition = { file: string; line: number; name: string; value?: true };

/**
 * rust-analyzer's answer for the name at a place: the definition in the repo it names, an external
 * one, or why there is none, in words and as the reason it states (README.md, "Why a call is
 * unresolved"); a reason is absent only where no reason is true of rust-analyzer's facts.
 */
export type Answer = { repo: Definition } | { external: string } | { unresolved: string; reason?: UnresolvedReason };

/** A callee that is a path (The Rust Reference, "Paths"): a name, a path with segments, or either with generic arguments. */
const PATH_CALLEES: ReadonlySet<string> = new Set(["identifier", "scoped_identifier", "generic_function"]);

/**
 * The call expression around the name at `pos`: the whole call, receiver and arguments included;
 * in a macro's input, the name and the group in parentheses after it; else the name. `byPath` is
 * set on a call expression whose callee is a path.
 */
function callExtent(root: Node, pos: number, length: number): { start: number; end: number; byPath?: true } {
  const name = root.descendantForIndex(pos, pos + length);
  for (let n: Node | null = name; n !== null; n = n.parent) {
    const callee = n.type === "call_expression" ? n.childForFieldName("function") : null;
    if (callee !== null && callee.startIndex <= pos && callee.endIndex >= pos + length) return { start: n.startIndex, end: n.endIndex, ...(PATH_CALLEES.has(callee.type) ? { byPath: true as const } : {}) };
  }
  const args = name !== null && isNameToken(name) && name.parent?.type === "token_tree" ? name.nextSibling : null;
  if (args?.type === "token_tree" && args.firstChild?.type === "(") return { start: pos, end: args.endIndex };
  return { start: pos, end: pos + length };
}

/** The items a built-in derive may be on (The Rust Reference, "Derive"). */
const DERIVABLE_ITEMS: ReadonlySet<string> = new Set(["struct_item", "enum_item", "union_item"]);

/** Comments, which may stand between an item and its attributes. */
const COMMENTS: ReadonlySet<string> = new Set(["line_comment", "block_comment"]);

/** An assignment, plain or compound, whose `left` is the place it writes (The Rust Reference, "Assignment expressions"). */
const ASSIGNMENTS: ReadonlySet<string> = new Set(["assignment_expression", "compound_assignment_expr"]);

/** The function item a node is in, a closure being part of it; null outside any. */
function functionAround(node: Node): Node | null {
  for (let n = node.parent; n !== null; n = n.parent) if (n.type === "function_item") return n;
  return null;
}

/**
 * rust-analyzer's answers, read from its output for the repo's files. `parser` reads the files it
 * reports errors in, for the extent of a call there. Call `close` when done.
 */
export function readAnswers(
  files: ReadonlyMap<string, string>,
  out: RustAnalyzerOutput,
  parser: Parser,
): {
  at(file: string, pos: number, length: number): Answer;
  asCall(file: string, pos: number, length: number): Answer | null;
  ownClosure(file: string, pos: number, length: number): boolean;
  implementations(file: string, pos: number): Definition[];
  close(): void;
} {
  // Every document, by its path from the repo's root.
  const documents = new Map<string, ScipDocument>();
  for (const { root, documents: docs } of out.workspaces) for (const doc of docs) documents.set(root === "." ? doc.path : `${root}/${doc.path}`, doc);
  const starts = new Map<string, number[]>();
  const startsOf = (file: string, text: string) => {
    let s = starts.get(file);
    if (s === undefined) starts.set(file, (s = lineStarts(text)));
    return s;
  };
  // Where each symbol is defined, the repo's own packages, and the symbols defined at two places,
  // which name no one definition. A symbol's kind, as rust-analyzer gives it.
  const defined = new Map<string, Definition>();
  // The UTF-16 offset of each definition's name in its file.
  const definedAt = new Map<string, number>();
  const twice = new Set<string>();
  const ownPackages = new Set<string>();
  const kinds = new Map<string, number>();
  for (const [file, doc] of documents) {
    for (const [symbol, kind] of doc.kinds) kinds.set(symbol, kind);
    const text = files.get(file);
    if (text === undefined) continue;
    for (const o of doc.occurrences) {
      if ((o.roles & ROLE_DEFINITION) === 0 || isLocal(o.symbol)) continue;
      ownPackages.add(packageOf(o.symbol));
      const s = startsOf(file, text);
      const start = offsetOf(text, s, o.line, o.start, doc.encoding);
      const end = offsetOf(text, s, o.endLine, o.end, doc.encoding);
      const name = identifierName(text.slice(start, end));
      const prior = defined.get(o.symbol);
      if (prior === undefined) {
        defined.set(o.symbol, { file, line: o.line + 1, name, ...(VALUE_KINDS.has(doc.kinds.get(o.symbol) ?? 0) ? { value: true as const } : {}) });
        definedAt.set(o.symbol, start);
      } else if (prior.file !== file || prior.line !== o.line + 1) twice.add(o.symbol);
    }
  }
  // The symbols each document gives at each place, `line:character`, but definitions.
  const at = new Map<ScipDocument, Map<string, Set<string>>>();
  const symbolsAt = (doc: ScipDocument, line: number, column: number): Set<string> | undefined => {
    let byPlace = at.get(doc);
    if (byPlace === undefined) {
      byPlace = new Map();
      for (const o of doc.occurrences) {
        if ((o.roles & ROLE_DEFINITION) !== 0) continue;
        const key = `${o.line}:${o.start}`;
        byPlace.set(key, (byPlace.get(key) ?? new Set()).add(o.symbol));
      }
      at.set(doc, byPlace);
    }
    return byPlace.get(`${line}:${column}`);
  };
  // Each file's tree, parsed when a rule first reads it; null when it does not parse.
  const trees = new Map<string, Node | null>();
  const treeOf = (file: string, text: string): Node | null => {
    if (!trees.has(file)) trees.set(file, parser.parse(text)?.rootNode ?? null);
    return trees.get(file)!;
  };
  // The errors, by file.
  const errors = new Map<string, ReportedError[]>();
  for (const e of out.errors) errors.set(e.file, [...(errors.get(e.file) ?? []), e]);
  // Whether an error rust-analyzer reports inside the call leaves its answer unproven. A call whose
  // callee is a path to a free function keeps its answer: Rust resolves a path to an item by scope
  // alone, never by argument types or trait bounds (The Rust Reference, "Paths", "Name
  // resolution"), so no error can change which function the path names.
  const inError = (file: string, text: string, pos: number, length: number, symbol: string): boolean => {
    const here = errors.get(file);
    if (here === undefined) return false;
    const root = treeOf(file, text);
    if (root === null) return true;
    const extent = callExtent(root, pos, length);
    if (!here.some((e) => e.start < extent.end && e.end > extent.start)) return false;
    return !(extent.byPath === true && isFreeFunction(symbol));
  };
  // Whether a file is in a workspace rust-analyzer could not index: then it failed, and no answer
  // there is its own.
  const inUnindexed = (file: string): boolean => out.unindexed.some((root) => root === "." || file.startsWith(`${root}/`));
  // Whether the type `type` names carries a built-in derive of `trait` (The Rust Reference,
  // "Derive"): a `derive` attribute on its definition, a struct, an enum or a union, holding a name
  // the index gives as that trait's built-in derive macro.
  const derivesBuiltin = (type: string, trait: string): boolean => {
    const definition = defined.get(type);
    const offset = definedAt.get(type);
    const text = definition === undefined ? undefined : files.get(definition.file);
    const doc = definition === undefined ? undefined : documents.get(definition.file);
    if (definition === undefined || offset === undefined || text === undefined || doc === undefined) return false;
    const root = treeOf(definition.file, text);
    const name = root?.descendantForIndex(offset, offset + 1) ?? null;
    const item = name?.parent ?? null;
    if (name === null || item === null || !DERIVABLE_ITEMS.has(item.type) || !item.childForFieldName("name")?.equals(name)) return false;
    const starts = startsOf(definition.file, text);
    for (let a = item.previousNamedSibling; a !== null && (a.type === "attribute_item" || COMMENTS.has(a.type)); a = a.previousNamedSibling) {
      const attribute = a.type === "attribute_item" ? a.namedChildren.find((c) => c.type === "attribute") : undefined;
      const args = attribute?.childForFieldName("arguments");
      if (attribute === undefined || attribute.namedChild(0)?.text !== "derive" || args === null || args === undefined) continue;
      for (const id of args.descendantsOfType("identifier")) {
        const place = placeOf(text, starts, id.startIndex, doc.encoding);
        if ([...(symbolsAt(doc, place.line, place.column) ?? [])].some((symbol) => isBuiltinDerive(symbol, trait))) return true;
      }
    }
    return false;
  };
  // The method of a trait an implementation's header names, the trait's own symbol then the method's
  // descriptor (`a/Shape#area().`), and the repo's definitions of it, each a method an `impl Trait for
  // X` block defines. Built when first asked.
  let implemented: Map<string, Definition[]> | undefined;
  const implementedMethods = (): Map<string, Definition[]> => {
    if (implemented !== undefined) return implemented;
    implemented = new Map();
    for (const [file, doc] of documents) {
      const text = files.get(file);
      if (text === undefined) continue;
      for (const o of doc.occurrences) {
        if ((o.roles & ROLE_DEFINITION) === 0 || twice.has(o.symbol)) continue;
        const descriptor = traitImplMethodDescriptor(o.symbol);
        const definition = descriptor === null ? undefined : defined.get(o.symbol);
        const offset = definedAt.get(o.symbol);
        if (descriptor === null || definition === undefined || offset === undefined || definition.file !== file) continue;
        const trait = implementedTrait(file, text, doc, offset);
        if (trait === null) continue;
        const key = `${trait}${descriptor}`;
        implemented.set(key, [...(implemented.get(key) ?? []), definition]);
      }
    }
    return implemented;
  };
  // The symbol of the trait whose implementation defines the method named at `offset`: the one
  // global type symbol rust-analyzer gives at the trait's name in the `impl Trait for X` header.
  const implementedTrait = (file: string, text: string, doc: ScipDocument, offset: number): string | null => {
    const name = treeOf(file, text)?.descendantForIndex(offset, offset + 1) ?? null;
    const fn = name?.parent ?? null;
    const body = fn?.parent ?? null;
    const impl = body?.parent ?? null;
    if (name === null || fn?.type !== "function_item" || !fn.childForFieldName("name")?.equals(name)) return null;
    if (body?.type !== "declaration_list" || impl?.type !== "impl_item" || !impl.childForFieldName("body")?.equals(body)) return null;
    let trait = impl.childForFieldName("trait");
    if (trait?.type === "generic_type") trait = trait.childForFieldName("type");
    if (trait?.type === "scoped_type_identifier") trait = trait.childForFieldName("name");
    if (trait?.type !== "type_identifier") return null;
    const place = placeOf(text, startsOf(file, text), trait.startIndex, doc.encoding);
    const symbols = [...(symbolsAt(doc, place.line, place.column) ?? [])];
    return symbols.length === 1 && !isLocal(symbols[0]!) && symbols[0]!.endsWith("#") ? symbols[0]! : null;
  };
  // The symbols rust-analyzer gives at the name at `pos`, or why it gives none.
  const symbolsOf = (file: string, pos: number): Set<string> | Answer => {
    const doc = documents.get(file);
    const text = files.get(file);
    if (doc === undefined || text === undefined) return notLoaded(file);
    const place = placeOf(text, startsOf(file, text), pos, doc.encoding);
    return symbolsAt(doc, place.line, place.column) ?? { unresolved: "no symbol", reason: "no-declaration" };
  };
  // A file rust-analyzer gives no document for: one of a workspace it could not index, where it
  // failed; else one it does not load, where it gives no declaration at all.
  const notLoaded = (file: string): Answer =>
    inUnindexed(file) ? { unresolved: "a file of a workspace rust-analyzer could not index", reason: "tool-error" } : { unresolved: "a file rust-analyzer does not load", reason: "no-declaration" };
  const answers = {
    at(file: string, pos: number, length: number): Answer {
      const text = files.get(file);
      const symbols = symbolsOf(file, pos);
      if (!(symbols instanceof Set) || text === undefined) return symbols instanceof Set ? notLoaded(file) : symbols;
      if (symbols.size !== 1) return { unresolved: "more than one symbol", reason: "ambiguous" };
      let symbol = [...symbols][0]!;
      // rust-analyzer gives a local symbol to a binding, a variable or a parameter; an item, one in a
      // function's body too, has a global symbol.
      if (isLocal(symbol)) return { unresolved: "a local", reason: "indirect" };
      if (inError(file, text, pos, length, symbol)) return { unresolved: "an error in the call", reason: "tool-error" };
      // A variant is its enum's: a construction resolves to the type (CODE_GRAPH.md, "Name-based and type-based resolution").
      if (kinds.get(symbol) === KIND_ENUM_MEMBER) {
        const owner = ownerOfType(symbol);
        if (owner === null) return { unresolved: "a variant of no type" };
        symbol = owner;
      }
      if (twice.has(symbol)) return { unresolved: "a symbol defined at two places", reason: "ambiguous" };
      const definition = defined.get(symbol);
      if (definition !== undefined) return { repo: definition };
      if (!ownPackages.has(packageOf(symbol))) return { external: packageOf(symbol) };
      // A method a built-in derive writes has no definition; the code is its type's, so it resolves
      // to the type, as a variant does to its enum. A proc macro's output is not expanded, so it has none.
      const impl = traitImplMethod(symbol);
      const type = impl === null || twice.has(impl.type) ? undefined : defined.get(impl.type);
      if (impl !== null && type !== undefined && derivesBuiltin(impl.type, impl.trait)) return { repo: type };
      return { unresolved: "a symbol of the repo with no definition in it", reason: "no-declaration" };
    },
    // A name written as a call in a macro's input: answered as a call when the one symbol at it is
    // a function or a method; null, so dropped, otherwise.
    asCall(file: string, pos: number, length: number): Answer | null {
      const symbols = symbolsOf(file, pos);
      if (!(symbols instanceof Set) || symbols.size !== 1 || !isFunction([...symbols][0]!)) return null;
      return answers.at(file, pos, length);
    },
    // A call of a local closure (CODE_GRAPH.md, "A call proven to run code of its own named symbol is
    // resolved, with no edge"): its callee is a plain name, the one symbol at it is a local, bound at
    // one place, by a `let` with no `mut` whose pattern is that name and whose value is a closure
    // written there, in the same function item as the call, and never assigned again; and
    // rust-analyzer reports no error inside the call.
    ownClosure(file: string, pos: number, length: number): boolean {
      const doc = documents.get(file);
      const text = files.get(file);
      const symbols = symbolsOf(file, pos);
      if (doc === undefined || text === undefined || !(symbols instanceof Set) || symbols.size !== 1) return false;
      const symbol = [...symbols][0]!;
      const root = treeOf(file, text);
      if (!isLocal(symbol) || root === null) return false;
      const callee = root.descendantForIndex(pos, pos + length);
      const call = callee?.parent ?? null;
      if (callee?.type !== "identifier" || call?.type !== "call_expression" || !call.childForFieldName("function")?.equals(callee)) return false;
      if (inError(file, text, pos, length, symbol)) return false;
      const starts = startsOf(file, text);
      const nodeAt = (o: { line: number; start: number }): Node | null => {
        const offset = offsetOf(text, starts, o.line, o.start, doc.encoding);
        return root.descendantForIndex(offset, offset + 1);
      };
      const occurrences = doc.occurrences.filter((o) => o.symbol === symbol);
      const definitions = occurrences.filter((o) => (o.roles & ROLE_DEFINITION) !== 0);
      if (definitions.length !== 1) return false;
      const binding = nodeAt(definitions[0]!);
      const bound = binding?.parent ?? null;
      if (binding?.type !== "identifier" || bound?.type !== "let_declaration" || !bound.childForFieldName("pattern")?.equals(binding)) return false;
      if (bound.children.some((c) => c.type === "mutable_specifier") || bound.childForFieldName("alternative") !== null) return false;
      if (bound.childForFieldName("value")?.type !== "closure_expression") return false;
      const fn = functionAround(bound);
      if (fn === null || !functionAround(call)?.equals(fn)) return false;
      return !occurrences.some((o) => {
        const node = nodeAt(o);
        const parent = node?.parent ?? null;
        return node !== null && parent !== null && ASSIGNMENTS.has(parent.type) && parent.childForFieldName("left")?.equals(node) === true;
      });
    },
    // The repo's definitions of the trait's method the one symbol at the name names, each a method an
    // implementation of that trait defines; none for any other symbol, as an implementation's own
    // method, which a call on a concrete type gives.
    implementations(file: string, pos: number): Definition[] {
      const symbols = symbolsOf(file, pos);
      if (!(symbols instanceof Set) || symbols.size !== 1) return [];
      return implementedMethods().get([...symbols][0]!) ?? [];
    },
    close() {
      for (const root of trees.values()) root?.tree.delete();
      trees.clear();
    },
  };
  return answers;
}

/** An unresolved answer, with its reason when one is stated. */
const unresolved = (reason: UnresolvedReason | undefined): ToolAnswer => (reason === undefined ? { state: "unresolved" } : { state: "unresolved", reason });

/**
 * The may edges of a call whose symbol is a trait's method (CODE_GRAPH.md, "The first may edges are
 * dispatch to an override"): `nodes` are the definitions, a method each implementation of the trait in
 * the repo defines; the call's own must-edge node is never one too, a node is named once, and a
 * definition that is no one node is dropped.
 */
function withOverrides(answer: ToolAnswer, nodes: readonly number[]): ToolAnswer {
  const must: readonly number[] = "nodes" in answer ? answer.nodes : [];
  const may = [...new Set(nodes)].filter((n) => !must.includes(n));
  return may.length === 0 ? answer : { ...answer, may: [{ rule: OVERRIDE_RULE, nodes: may as [number, ...number[]] }] };
}

/** The answers for the graph's calls, one per call, in order. */
export function answerCalls(input: ToolInput, out: RustAnalyzerOutput, parser: Parser): ToolAnswer[] {
  const nodesByFile = new Map<string, { index: number; name: string; start: number; end: number }[]>();
  input.nodes.forEach((node, index) => nodesByFile.set(node.path, [...(nodesByFile.get(node.path) ?? []), { index, ...node }]));
  // The node a definition is, by place: in its file, of its name, its lines holding the
  // definition's; when two hold it, the one that starts on its line. With several, no proof picks
  // one; with none, a definition that holds a value, a field, a constant or a static that is no
  // node, is a value the call calls. A function that is no node, as one a macro writes or one of an
  // `extern` block, has no reason that is true of it.
  const nodeOf = (d: Definition): ToolAnswer => {
    const holding = (nodesByFile.get(d.file) ?? []).filter((n) => identifierName(n.name) === d.name && n.start <= d.line && n.end >= d.line);
    const chosen = holding.length > 1 ? holding.filter((n) => n.start === d.line) : holding;
    if (chosen.length === 1) return { nodes: [chosen[0]!.index] };
    return unresolved(chosen.length > 1 ? "ambiguous" : d.value ? "indirect" : undefined);
  };
  const answers = readAnswers(input.files, out, parser);
  try {
    return input.calls.map((call): ToolAnswer => {
      const a = call.inMacro ? answers.asCall(call.path, call.pos, call.name.length) : answers.at(call.path, call.pos, call.name.length);
      if (a === null) return { call: false };
      if (!call.inMacro && "unresolved" in a && answers.ownClosure(call.path, call.pos, call.name.length)) return { call: "own" };
      if ("unresolved" in a) return unresolved(a.reason);
      const answer = "repo" in a ? nodeOf(a.repo) : EXTERNAL;
      if ("call" in answer || ("state" in answer && answer.state === "unresolved")) return answer;
      const candidates = answers.implementations(call.path, call.pos).flatMap((d) => {
        const node = nodeOf(d);
        return "nodes" in node && node.nodes.length === 1 ? [node.nodes[0]] : [];
      });
      return withOverrides(answer, candidates);
    });
  } finally {
    answers.close();
  }
}

/** rust-analyzer, the type-based tool for Rust. */
export const rustAnalyzer: LanguageTool = {
  name: "rust-analyzer",
  // The user's copy comes from rustup, which puts it in Cargo's bin folder (The rustup book,
  // "Installation"), or is on PATH; else code-graph's.
  copy: {
    program: RUST_ANALYZER,
    what: "rust-analyzer",
    versionArgs: ["--version"],
    env: TOOL_ENV,
    report: ({ stdout }) => stdout.trim(),
    lowest: `rust-analyzer of Rust ${LOWEST_TOOLCHAIN}, or a release of rust-analyzer's own from ${LOWEST_COMMIT_DAY}`,
    supported: supportedRustAnalyzer,
    userPlaces: () => [path.join(cargoHome(), "bin")],
    programInstalls: true,
    release: RUST_ANALYZER_PIN,
  },
  reads: (file) => (MANIFESTS as readonly string[]).includes(path.posix.basename(file)),
  async open(_repoDir, found, loadParsers) {
    const program = found.path ?? RUST_ANALYZER;
    // The parser that finds a call's extent, loaded only when the tool opens.
    const parser = (await loadParsers(["rust"])).get("rust");
    if (parser === undefined) return { unavailable: "the Rust grammar did not load" };
    return {
      answer(input, note, readFrom) {
        const locks = locksOf(input);
        readFrom([...registryCrates(locks), ...gitPackages(locks)]);
        const out = runRustAnalyzer(input, program);
        for (const failed of out.failed) note(failed);
        if (out.workspaces.length === 0 && out.failed.length === 0) note("no Cargo.toml: rust-analyzer loads no file");
        return answerCalls(input, out, parser);
      },
    };
  },
  // The installed packages are Cargo's registry on disk: of each crate Cargo.lock resolves from a
  // registry, whether Cargo has unpacked it, in any registry's folder; of each package it resolves
  // from git, whether Cargo has checked its commit out. Then the toolchain rust-analyzer sees.
  builtWith(_repoDir: string, places: readonly string[]): BuiltWith {
    const home = cargoHome();
    const sources = path.join(home, ...REGISTRY_SOURCES);
    let registries: string[] = [];
    try {
      registries = readdirSync(sources).sort();
    } catch {
      // No registry on disk: no crate is held.
    }
    const isHeld = (place: string): boolean =>
      place.startsWith(GIT_PLACE) ? checkoutHeld(home, place.slice(place.lastIndexOf("#") + 1)) : registries.some((r) => existsSync(path.join(sources, r, place)));
    const held = places.map((place) => `${place}: ${isHeld(place) ? "held" : "not held"}`);
    return { packages: [`registry: ${sources}`, ...held, ...rustToolchain()].join("\n") };
  },
};
