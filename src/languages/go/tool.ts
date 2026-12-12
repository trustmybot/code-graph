// Type-based resolution for Go (trustmybot/tmb#352): Go's own type checker, go/types, makes the edges of the graph's
// calls. It asks the compiler; it does not imitate it. code-graph carries a small helper (gotypes.go) that
// uses only Go's standard library, and runs it with the user's own `go`: `go list` lays the repo's
// packages out under the default build configuration, and go/types checks them. For each call the
// built-in parser found, the declaration go/types names is:
// - resolved, when it is in the repo and exactly one node of the graph: of its name, in its file,
//   the innermost whose lines hold the declaration's name;
// - external, when it is outside the repo: Go's standard library, a module on disk, or a
//   predeclared name such as `len`;
// - resolved with no edge, when the callee is a local variable the helper proves holds one function
//   literal of the call's own function declaration: the call runs code of its own named symbol
//   (CODE_GRAPH.md, "A call proven to run code of its own named symbol is resolved, with no edge");
// - unresolved, otherwise: no answer, any other local, a parameter, a field, an error the type
//   checker reports in the call, or a file it does not load (one its build constraints leave out).
//   Each states the reason the helper reads off the type checker's facts (README.md, "Why a call is
//   unresolved").
// A call of an interface method also gets a may edge, rule `override`, to the method of each repo
// type that implements the interface, and keeps its state (README.md, "May edges: dispatch through
// an interface").
//
// It runs no code of the repo and downloads nothing. The repo's files are read from the commit;
// the modules it needs from the module cache on disk (GOPROXY=off), and without them a call into
// them is unresolved. The `go` is the user's, as the find order finds it (tool-copy.ts): code-graph installs
// a tool, never a language. Without it, type-based resolution for Go cannot run, and name-based resolution makes
// the edges.
//
// The helper is built once (CODE_GRAPH.md, "Go's helper is built once"; trustmybot/tmb#394): the
// first time a Go repo is indexed, with the user's `go`, the same one that then runs its `go list`,
// into code-graph's tools folder under its name and its key, `<state>/tools/gotypes/<key>/gotypes`. The key
// is a digest of all the build rests on: the source, the build's go.mod and recipe, the exact Go
// version and the machine's kind. A helper built by an older Go than the one that runs `go list`
// gives wrong answers, so a new key builds a new helper, and the old one is removed once it is
// built. The build takes none of the user's Go settings; the run takes them as before.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import GOTYPES from "./gotypes.go" with { type: "text" };
import { atLeast, machinePlaces, toolsFolder, versionNumbers } from "../tool-kit.ts";
import type { BuiltHelper, BuiltWith, FoundCopy, LanguageTool, MayEdges, ToolAnswer, ToolInput, UnresolvedReason } from "../contract.ts";
import { foldersOf } from "../kit.ts";

/** The settings files of a Go module or workspace that the go command reads beside the code ("Modules", "Workspaces", "Vendoring"). */
export const SETTINGS_FILES = ["go.mod", "go.sum", "go.work", "go.work.sum", "vendor/modules.txt"] as const;

/**
 * The environment the helper runs in: no module is downloaded (GOPROXY=off), no other Go
 * toolchain is fetched (GOTOOLCHAIN=local), and no C compiler runs, so cgo's files are left out
 * (CGO_ENABLED=0).
 */
export const HELPER_ENV = { GOPROXY: "off", GOTOOLCHAIN: "local", CGO_ENABLED: "0", GOWORK: "off" } as const;

/** The longest the helper's output may be. */
const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

const EXTERNAL: ToolAnswer = { state: "external" };

/** The rule a may edge to a method that implements a called interface method is made by (CODE_GRAPH.md, "The first may edges are dispatch to an override"). */
export const OVERRIDE_RULE = "override";
const OWN: ToolAnswer = { call: "own" };

/** What a declaration in the repo must be to be a node of the graph: no local, parameter or field. */
export const NODE_DECLARATIONS: ReadonlySet<string> = new Set(["func", "method", "interface method", "type", "var", "const"]);

/** The helper's answer for one call; see gotypes.go. */
export type HelperCall = {
  file: string;
  pos: number;
  off: number;
  line: number;
  name: string;
  /** How the callee is written: a name (`f`), through a package's name (`pkg.F`), a selector (`x.f`), or other. */
  callee: "name" | "pkgname" | "selector" | "other";
  kind: "call" | "conversion" | "builtin";
  /** `reason`, on an unresolved answer or a repo answer of a variable, a parameter or a field: why the call has no target; absent when none is true. */
  answer: { repo?: HelperPlace; external?: string; own?: boolean; unresolved?: string; reason?: UnresolvedReason };
  /** For a call of an interface method: each repo method it may run by dispatch, a method of a repo type that implements the interface; absent when none. */
  may?: HelperPlace[];
};

/** A declaration in a file of the repo, as the helper names it. */
export type HelperPlace = { file: string; line: number; name: string; what: string };

/**
 * The helper's output; see gotypes.go. `cannotCheck` names each package, or module, the type
 * checker could not check at all, with why: then its answers are no answers.
 */
export type HelperOutput = { go: string; modules: string[]; errors: number; firstErrors: string[]; cannotCheck: string[]; loaded: string[]; calls: HelperCall[] };

/** An unresolved answer, with its reason when one is stated. */
const unresolved = (reason: UnresolvedReason | undefined): ToolAnswer => (reason === undefined ? { state: "unresolved" } : { state: "unresolved", reason });

/** The program type-based resolution for Go runs: the user's own `go`. */
export const GO = "go";

/**
 * The lowest Go code-graph supports: the helper calls go/ast's Unparen, which Go 1.22 added (Go's API
 * list, api/go1.22.txt).
 */
export const LOWEST_GO = "1.22";

/** `go version`: `go version go<version>[-…] <os>/<arch>`, or a development build's `devel go<version>-…`. */
const VERSION_LINE = /\bgo(\d+(?:\.\d+)*)/;

/** Whether a report is at or above the lowest Go code-graph supports. */
export function supportedGo(report: string): boolean {
  const match = VERSION_LINE.exec(report.replace(/^go version /, ""));
  return match !== null && atLeast(versionNumbers(match[1]!), versionNumbers(LOWEST_GO));
}

/** The files that list the module versions a module or a workspace needs, with their checksums ("go.sum files"). */
const SUM_FILES = ["go.sum", "go.work.sum"] as const;

/**
 * A module path or version as the module cache writes it: each capital letter as `!` and the letter
 * in lower case, so the cache is the same on a file system that ignores case (Go Modules Reference,
 * "Module cache"; golang.org/x/mod/module, EscapePath).
 */
const caseEncoded = (text: string): string => text.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);

/**
 * The module cache's folder for each module version the repo's go.sum files list, by path from the
 * module cache: `<module>@<version>`, case-encoded. A line for a module's go.mod alone
 * (`<version>/go.mod`) names no module's code, so it names no folder.
 */
export function cacheFolders(sums: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const text of sums) {
    for (const line of text.split("\n")) {
      const [module, version] = line.trim().split(/\s+/);
      if (module === undefined || version === undefined || version.endsWith("/go.mod")) continue;
      out.add(`${caseEncoded(module)}@${caseEncoded(version)}`);
    }
  }
  return [...out].sort();
}

/** The helper's name: its folder in code-graph's tools folder, and its program's name there. */
export const HELPER = "gotypes";

/** The helper's file name on this platform. */
const helperFile = (): string => (process.platform === "win32" ? `${HELPER}.exe` : HELPER);

/**
 * The go.mod the helper is built under, in a folder of its own: no go.mod above the folder takes the
 * build over, and the helper compiles at the language level of the lowest Go code-graph supports.
 */
export const BUILD_GO_MOD = `module code-graph.invalid/${HELPER}\n\ngo ${LOWEST_GO}\n`;

/** How the helper is built: with no build paths and no version control facts in it, so one source and one Go build one program. */
export const BUILD_FLAGS = ["-trimpath", "-buildvcs=false"] as const;

/**
 * The environment the helper is built in, over the user's with every Go setting taken out (each
 * variable `go env` reports, and its settings file, GOENV): nothing is downloaded and no other
 * toolchain fetched, no workspace takes over, no C compiler runs, and it is built for this machine.
 */
export const BUILD_ENV = { GOENV: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOWORK: "off", CGO_ENABLED: "0", GOFLAGS: "" } as const;

/** The build's recipe, as the key reads it: its flags and environment. */
const BUILD_RECIPE = JSON.stringify({ flags: BUILD_FLAGS, env: BUILD_ENV });

/** The digest of the helper's source code-graph carries. */
export const HELPER_SOURCE = createHash("sha256").update(GOTYPES).digest("hex");

/** What a built helper rests on: its source, the build's go.mod and recipe, the Go that builds it, exactly, and the machine's kind. */
export type HelperParts = { source: string; goMod: string; recipe: string; goVersion: string; host: string };

/** The helper's key: a digest of all it rests on. Where the `go` is is not part of it: one Go version builds one program. */
export function helperKey(parts: HelperParts): string {
  return createHash("sha256").update(JSON.stringify([parts.source, parts.goMod, parts.recipe, parts.goVersion, parts.host])).digest("hex");
}

/** What `go env` reports of a `go`, run as the helper runs it, with the user's own settings. */
type GoEnv = Record<string, string>;

/** The `go`'s environment as it reports it, or why it does not say. */
function goEnv(program: string): GoEnv | { fails: string } {
  const run = spawnSync(program, ["env", "-json"], { encoding: "utf8", env: { ...process.env, ...HELPER_ENV } });
  if (run.error !== undefined) return { fails: run.error.message };
  if (run.status !== 0) return { fails: `\`go env\` failed: ${(run.stderr ?? "").trim()}` };
  try {
    return JSON.parse(run.stdout) as GoEnv;
  } catch {
    return { fails: "`go env -json` gave no settings" };
  }
}

/** The helper the `go` builds and where it is kept in the tools folder, from what `go env` reports. */
function helperOf(env: GoEnv, stateDir: string): BuiltHelper {
  const builtBy = env.GOVERSION ?? "";
  const key = helperKey({ source: HELPER_SOURCE, goMod: BUILD_GO_MOD, recipe: BUILD_RECIPE, goVersion: builtBy, host: `${env.GOHOSTOS ?? ""}/${env.GOHOSTARCH ?? ""}` });
  const file = path.join(toolsFolder(stateDir), HELPER, key, helperFile());
  return { name: HELPER, key, source: HELPER_SOURCE, builtBy, path: file, built: existsSync(file) };
}

/** The helper the `go` builds, and whether it is built; null when the `go` does not say what it is. */
export function goHelper(program: string, stateDir: string): BuiltHelper | null {
  const env = goEnv(program);
  return "fails" in env ? null : helperOf(env, stateDir);
}

/**
 * The helper the `go` builds: built once, the first time it is asked for. It is built in a folder of
 * its own under a temporary name and moved into place, so two builds at once each leave a whole
 * program; then each helper of another key is removed. Throws why it could not be built.
 */
export function builtHelper(program: string, stateDir: string): string {
  const env = goEnv(program);
  if ("fails" in env) throw new Error(`the Go helper could not be built: ${env.fails}`);
  const helper = helperOf(env, stateDir);
  if (helper.built) return helper.path;
  const folder = path.dirname(helper.path);
  mkdirSync(folder, { recursive: true });
  const work = mkdtempSync(path.join(folder, ".build-"));
  try {
    writeFileSync(path.join(work, `${HELPER}.go`), GOTYPES);
    writeFileSync(path.join(work, "go.mod"), BUILD_GO_MOD);
    // None of the user's Go settings; the user's build cache, and the `go`'s own root.
    const user = Object.fromEntries(Object.entries(process.env).filter(([name]) => !(name in env)));
    const buildEnv = { ...user, ...BUILD_ENV, GOCACHE: env.GOCACHE ?? "", GOROOT: env.GOROOT ?? "" };
    const out = path.join(work, helperFile());
    const run = spawnSync(program, ["build", ...BUILD_FLAGS, "-o", out, "."], { cwd: work, encoding: "utf8", env: buildEnv });
    if (run.error !== undefined || run.status !== 0) throw new Error(`the Go helper could not be built: ${run.error?.message ?? (run.stderr ?? "").trim()}`);
    renameSync(out, helper.path);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const all = path.dirname(folder);
  for (const other of readdirSync(all)) {
    if (other !== helper.key && existsSync(path.join(all, other, helperFile()))) rmSync(path.join(all, other), { recursive: true, force: true });
  }
  return helper.path;
}

/**
 * Runs the helper on the repo's files at the commit, written to a scratch folder with the module
 * settings files of every folder that holds Go code, and returns its answer. The helper is the one
 * `program` builds, and its `go list` runs `program`. A package it could not check at all makes the
 * whole answer no answer: it throws why.
 */
export function runHelper(input: Pick<ToolInput, "files" | "read">, program: string = GO, helper: string = builtHelper(program, machinePlaces().stateDir)): HelperOutput {
  const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-gotypes-"));
  try {
    const repo = path.join(scratch, "repo");
    const write = (rel: string, text: string) => {
      const file = path.join(repo, ...rel.split("/"));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    for (const [rel, text] of input.files) if (rel.endsWith(".go")) write(rel, text);
    for (const dir of foldersOf(input.files.keys())) {
      for (const name of SETTINGS_FILES) {
        const rel = dir === "." ? name : `${dir}/${name}`;
        const text = input.read(rel);
        if (text !== undefined) write(rel, text);
      }
    }
    const run = spawnSync(helper, [program, repo], { cwd: scratch, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES, env: { ...process.env, ...HELPER_ENV } });
    if (run.error !== undefined || run.status !== 0) throw new Error(`the Go helper failed: ${run.error?.message ?? run.stderr.trim()}`);
    const out = JSON.parse(run.stdout) as HelperOutput;
    if (out.cannotCheck.length > 0) throw new Error(`go/types could not check ${out.cannotCheck.join("; ")}`);
    return out;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The answers for the graph's calls, one per call, in order. */
export function answerCalls(input: ToolInput, out: HelperOutput): ToolAnswer[] {
  const nodesByFile = new Map<string, { index: number; name: string; start: number; end: number }[]>();
  input.nodes.forEach((node, index) => {
    const here = nodesByFile.get(node.path) ?? [];
    here.push({ index, ...node });
    nodesByFile.set(node.path, here);
  });
  const byPlace = new Map<string, HelperCall>();
  // A call whose callee is no name: the graph names it by its callee's text, the helper by none.
  const nameless = new Map<string, HelperCall>();
  for (const c of out.calls) {
    if (c.name !== "") byPlace.set(`${c.file}\u0000${c.pos}\u0000${c.name}`, c);
    else nameless.set(`${c.file}\u0000${c.pos}`, c);
  }
  // A method of an interface sits inside its type, which may share its name: the declaration is the
  // innermost node that holds its line, when only one is. Several hold it alike: no proof picks one.
  const innermostOf = (place: HelperPlace): { index: number }[] => {
    const nodes = (nodesByFile.get(place.file) ?? []).filter((n) => n.name === place.name && n.start <= place.line && n.end >= place.line);
    const size = Math.min(...nodes.map((n) => n.end - n.start));
    return nodes.filter((n) => n.end - n.start === size);
  };
  // The call's may edges: each implementing method that is one node, once, never the must edge's
  // node; a place with no node, or several, is dropped.
  const mayOf = (c: HelperCall, must: number | undefined): MayEdges => {
    const nodes = new Set<number>();
    for (const place of c.may ?? []) {
      const found = innermostOf(place);
      if (found.length === 1 && found[0]!.index !== must) nodes.add(found[0]!.index);
    }
    const [first, ...more] = [...nodes];
    return first === undefined ? {} : { may: [{ rule: OVERRIDE_RULE, nodes: [first, ...more] }] };
  };
  const answerOf = (c: HelperCall): ToolAnswer => {
    const { repo, external, own, reason } = c.answer;
    if (external !== undefined) return { ...EXTERNAL, ...mayOf(c, undefined) };
    if (own === true) return OWN;
    if (repo === undefined || !NODE_DECLARATIONS.has(repo.what)) return { ...unresolved(reason), ...mayOf(c, undefined) };
    const innermost = innermostOf(repo);
    // None: a declaration that is no node, as one in a file the graph does not read, has no reason
    // that is true of it.
    if (innermost.length === 1) return { nodes: [innermost[0]!.index], ...mayOf(c, innermost[0]!.index) };
    return { ...unresolved(innermost.length > 1 ? "ambiguous" : undefined), ...mayOf(c, undefined) };
  };
  // A call the helper has none at, of its name, is unresolved: a nameless call at its place takes
  // that call's reason; any other, in a file the type checker does not load or at a place it names
  // no call, has no declaration.
  const noCall = (call: ToolInput["calls"][number]): ToolAnswer => {
    const at = nameless.get(`${call.path}\u0000${call.pos}`);
    if (at !== undefined) return unresolved(at.answer.reason);
    return unresolved("no-declaration");
  };
  return input.calls.map((call) => {
    const c = byPlace.get(`${call.path}\u0000${call.pos}\u0000${call.name}`);
    return c === undefined ? noCall(call) : answerOf(c);
  });
}

/** The go.sum files of every folder that holds Go code, and of each folder above it, at the commit. */
function sumsOf(input: Pick<ToolInput, "files" | "read">): string[] {
  const out: string[] = [];
  for (const dir of foldersOf(input.files.keys())) {
    for (const name of SUM_FILES) {
      const text = input.read(dir === "." ? name : `${dir}/${name}`);
      if (text !== undefined) out.push(text);
    }
  }
  return out;
}

/** Where the go command keeps the module cache, as `go env` reports it with the user's own settings; null when it does not say. */
function moduleCache(program: string): string | null {
  const run = spawnSync(program, ["env", "GOMODCACHE"], { encoding: "utf8", env: { ...process.env, ...HELPER_ENV } });
  return run.error === undefined && run.status === 0 && run.stdout.trim() !== "" ? run.stdout.trim() : null;
}

/**
 * The `go env` settings that select which files and packages the helper loads, recorded in what a
 * layer is built with. Each is read as `go env` reports it, run as the helper runs (HELPER_ENV).
 * - From `go help environment`, "General-purpose environment variables": GOFLAGS (flags such as
 *   -tags or -mod for every go command), GOOS and GOARCH (the target, hence the build constraints
 *   satisfied), GOWORK (the workspace, hence the main modules), GO111MODULE (module or GOPATH
 *   mode), GOROOT (the standard library's sources), GOPATH (where GOPATH mode finds packages, and
 *   the default module cache) and GOTOOLCHAIN (which Go runs).
 * - From the same, "Environment variables for use with cgo": CGO_ENABLED (the `cgo` build tag).
 * - From the same, "Architecture-specific environment variables", and `go help buildconstraint`:
 *   GO386, GOAMD64, GOARM, GOARM64, GOMIPS, GOMIPS64, GOPPC64, GORISCV64 and GOWASM set the
 *   GOARCH.feature build tags; `go env` reports the ones for the host's architecture.
 * - From the same, "Special-purpose environment variables": GOEXPERIMENT (toolchain experiments,
 *   which set goexperiment.* build tags) and GOFIPS140 ("select alternate versions of the
 *   cryptography source code").
 * go/build's documentation ("Build Constraints", "Go Path", and Default: "the GOARCH, GOOS,
 * GOROOT, and GOPATH environment variables") names the same inputs for which files are read.
 * Left out: settings that hold a temporary or per-run path (GOGCCFLAGS, which names a temporary
 * folder; GOMOD, the scratch folder's go.mod), and settings that do not change what is loaded: the
 * build cache (GOCACHE, GOCACHEPROG), telemetry, the proxy and checksum database (GOPROXY, GOSUMDB,
 * GOPRIVATE, GONOPROXY, GONOSUMDB, GOINSECURE, GOAUTH, GOVCS), and GOMODCACHE, whose place the
 * record already names.
 */
export const RECORDED_GO_SETTINGS = [
  "CGO_ENABLED",
  "GO111MODULE",
  "GO386",
  "GOAMD64",
  "GOARCH",
  "GOARM",
  "GOARM64",
  "GOEXPERIMENT",
  "GOFIPS140",
  "GOFLAGS",
  "GOMIPS",
  "GOMIPS64",
  "GOOS",
  "GOPATH",
  "GOPPC64",
  "GORISCV64",
  "GOROOT",
  "GOTOOLCHAIN",
  "GOWASM",
  "GOWORK",
] as const;

/** One line per recorded setting `go env` reports, `go env <NAME>: <value>`, sorted by name; a setting it does not report has no line. */
export function goSettings(env: Readonly<Record<string, string>>): string[] {
  return [...RECORDED_GO_SETTINGS]
    .sort()
    .filter((name) => typeof env[name] === "string")
    .map((name) => `go env ${name}: ${env[name]}`);
}

/** Go's type checker, the type-based tool for Go. */
export const goTypeChecker: LanguageTool = {
  name: "Go's type checker (go/types)",
  copy: {
    program: GO,
    what: "the `go` command",
    versionArgs: ["version"],
    env: HELPER_ENV,
    report: ({ stdout }) => stdout.trim(),
    lowest: `Go ${LOWEST_GO}`,
    supported: supportedGo,
    programInstalls: false,
  },
  open(_repoDir, found, _loadParsers, copyPlaces = machinePlaces()) {
    const program = found.path ?? GO;
    // The first index of a Go repo builds the helper; a failed build means name-based resolution.
    let helper: string;
    try {
      helper = builtHelper(program, copyPlaces.stateDir);
    } catch (error) {
      return { unavailable: error instanceof Error ? error.message : String(error) };
    }
    return {
      answer: (input: ToolInput, _note: (text: string) => void, readFrom: (places: readonly string[]) => void) => {
        readFrom(cacheFolders(sumsOf(input)));
        return answerCalls(input, runHelper(input, program, helper));
      },
    };
  },
  helper: (found: FoundCopy, stateDir: string) => goHelper(found.path ?? GO, stateDir),
  // The installed packages are the module cache: of each module version go.sum lists, whether the
  // cache holds it. Then the Go settings that select what is loaded (RECORDED_GO_SETTINGS).
  builtWith(_repoDir: string, places: readonly string[], found): BuiltWith {
    const program = found.path ?? GO;
    const cache = moduleCache(program);
    const held = places.map((place) => `${place}: ${cache !== null && existsSync(path.join(cache, ...place.split("/"))) ? "held" : "not held"}`);
    const env = goEnv(program);
    const settings = "fails" in env ? ["go env: none"] : goSettings(env);
    return { packages: [`module cache: ${cache ?? "none"}`, ...held, ...settings].join("\n") };
  },
};
