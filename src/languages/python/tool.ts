// Type-based resolution for Python (trustmybot/tmb#347): pyright makes the edges of the graph's calls. It asks
// pyright; it does not imitate it. For each call the built-in parser found, pyright's definition
// provider names the callee's declarations, all the questions asked of one program, and the call is:
// - resolved, when they are exactly one node of the graph: a declaration in the repo that is a node
//   by "Node labels", in the same file, of the same name, its lines overlapping the node's;
// - external, when every declaration is outside the repo: the standard library's stubs, or a package
//   the repo's environment installs;
// - unresolved, otherwise: no answer, a declaration that is no node (a parameter, a local, a
//   function or a class inside another), more than one node, or an answer for another call than the
//   one asked, such as a callee that is no name.
// The rules that answer each call, such as a callee answered from the type pyright gives it, live
// one per file in rules/ and are walked in the order rules/registry.ts gives (README.md, "Layout");
// this file names none of them.
// No answer is ever replaced by a guess, and none is corrected (CODE_GRAPH.md, "The tool's answer
// stands"). Two rules of the page read the tool's own answer: a function's `@overload` stubs are
// one function, the one definition that runs, so a stub matches no node by place, unless no
// definition follows the stubs and they are one node together; and a construction resolves to the
// class, which is what pyright names. Before any call is asked, each module modules/registry.ts
// lists, the code for one framework, gives its part (README.md, "The module contract"): in-memory
// copies of files, from which the calls of those files are answered, a file that imports from or
// subclasses a copied file with the types pyright infers from the copy; and the rules it adds,
// which take their places in the rules' lists. This file names no module.
//
// code-graph uses its pinned pyright, installed on ask into its tools folder (load.ts), loaded only when
// type-based resolution builds a Python graph, with the developer's own Python environment (CODE_GRAPH.md,
// "Type-based resolution for Python uses the developer's own Python"). pyright reads the repo's files from the commit, its
// copy's standard library stubs from memory, and the environment's packages from disk, with the
// project's config. The environment is the one the config names, pyright's own `venvPath` and
// `venv`, else the one folder at the top of the repo that holds `pyvenv.cfg`, else `python` on the
// PATH (chooseEnvironment). A folder the config names that is not there, or two or more at the top
// with no config naming one, is none, and the PATH is not tried. Neither is an environment git
// tracks: a folder environment whose `pyvenv.cfg` git tracks, or a Python on the PATH whose file,
// or the file it links to, git tracks. Whether one may be used is not settled, so none is started.
// A Python that merely sits in some repo's folder, as Homebrew's in its own repo, is used.
// The only Python ever started is the one on the PATH, once, to ask where its packages are, as
// pyright's own host does (askPackagePaths); a virtual environment's packages are read from its
// folder. With no environment, type-based resolution for Python does not run: the name-based edges stand and
// the freshness says "no Python environment found". A layer records pyright's version, the
// environments at the top of the repo, the Python on the PATH when it could decide, and what the
// environment read installs; a read that finds any changed rebuilds it (trustmybot/tmb#325).
import { spawnSync } from "node:child_process";
import { type Dirent, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, type Stats, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pythonFacts, STUB_EXTENSION, type Uri } from "./facts.ts";
import { answerAccesses } from "./fields.ts";
import { unresolvedReason } from "./reason.ts";
import { CALLEE_TEXT_MAX, enclosingNamedDef, FIXTURE_NODE, NODE, type ParseNode } from "./syntax.ts";
import { type Answered, innerCallOf, type MayCandidate, mayEdgeRules, type MayEdgeRule, mustEdgeRules, type NamedCall, NOT_MINE, type PythonCall, ruleContext } from "./rules/registry.ts";
import { moduleConfigFiles, moduleContributions, PYTHON_MODULES, type PythonModule } from "./modules/registry.ts";
import { type Exporting, loadPyright, PYRIGHT_DIR, PYRIGHT_HOLDS, TYPESHED_ROOT } from "./load.ts";
import type { FileSystem } from "./pyright.ts";
import type { AccessAnswer, BuiltWith, FoundCopy, LanguageTool, OpenedTool, ToolAnswer, ToolCall, ToolInput, ToolRelease } from "../contract.ts";
import { npmRelease } from "../npm.ts";
import { type CopyPlaces, machinePlaces, onPath } from "../tool-kit.ts";

/** The longest a call's text is kept as its name when its callee is no name (index.ts reads it here). */
export { CALLEE_TEXT_MAX };

const UNRESOLVED: ToolAnswer = { state: "unresolved" };

/**
 * An answer with a may edge rule's candidates added to its may edges, in the group labelled with the
 * rule's name, beside every other rule's group; none leaves it as it was.
 */
const withMayEdges = (answer: ToolAnswer, rule: MayEdgeRule, candidates: readonly MayCandidate[]): ToolAnswer => {
  if (candidates.length === 0 || "call" in answer) return answer;
  const groups = answer.may ?? [];
  const own = groups.find((g) => g.rule === rule.name);
  const [first, ...more] = [...new Set([...(own?.nodes ?? []), ...candidates.map((c) => c.node)])] as [number, ...number[]];
  const group = { rule: rule.name, nodes: [first, ...more] as const };
  return { ...answer, may: own === undefined ? [...groups, group] : groups.map((g) => (g === own ? group : g)) };
};

/** How many may edges an answer has, each rule's counted apart. */
const mayEdgeCount = (answer: ToolAnswer): number => ("may" in answer ? (answer.may ?? []).reduce((n, g) => n + g.nodes.length, 0) : 0);

/**
 * How many rounds the "every call" pass runs at most (rules/contract.ts, MayEdgeRule). A round may
 * make a call a caller through a may edge the round before named, so a chain of such callers N long
 * takes N rounds, and one more that adds nothing ends the pass. Each round only adds may edges its
 * rules license, so the cap bounds the work, not correctness: a longer chain keeps every may edge
 * found and lacks the rest, as any call the rules cannot follow does.
 */
const MAX_EVERY_CALL_ROUNDS = 8;

/**
 * A Python virtual environment is a folder that holds this file (PEP 405), which every tool that
 * makes one writes. The repo's own is such a folder at the top of its working tree.
 */
const ENVIRONMENT_MARK = "pyvenv.cfg";

/** The files of the commit pyright reads besides the `.py` files: the language's stubs, pyright's settings, and the settings files the modules read. */
export { STUB_EXTENSION };
const SETTINGS_FILES = new Set(["pyproject.toml", "pyrightconfig.json"]);

/** The folder of an environment that holds its installed packages. */
const SITE_PACKAGES = "site-packages";

/**
 * The pyright code-graph uses, and the only one: version 1.1.414 of its package, from the npm registry,
 * checked against the sha512 the registry publishes for it.
 */
export const PYRIGHT_PIN: ToolRelease = npmRelease("pyright", "1.1.414", "FPZZb51jepDX4eP7TEYDeNFtmE3WgwkkEcJpvH3/QmUSsj0EAy3LXu+xB4T/FWDejtsXlCfFr/rbWFjwuwuXww==");

/** The parts of pyright tool.ts uses, loaded on first use: type-based resolution alone needs them. */
type Pyright = { part: Exporting; stdlib: ReadonlyMap<string, string> };
/** Each copy loaded, by its folder. */
const loaded = new Map<string, Pyright>();

/** The copy of pyright in a folder, or why it cannot be loaded. */
async function pyrightAt(folder: string): Promise<Pyright | { unavailable: string }> {
  const known = loaded.get(folder);
  if (known !== undefined) return known;
  try {
    const { exporting, stdlib } = loadPyright(folder);
    // pyright loads its reader of `pyproject.toml` on its own, and reads no config before it has.
    await exporting("ensureTomlModuleLoaded").ensureTomlModuleLoaded();
    const copy = { part: exporting, stdlib };
    loaded.set(folder, copy);
    return copy;
  } catch (error) {
    return { unavailable: `the pyright at ${folder} did not load (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** The folders at the top of the repo's working tree that are virtual environments, by name. */
function topEnvironments(root: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && existsSync(path.join(root, e.name, ENVIRONMENT_MARK)))
    .map((e) => e.name)
    .sort();
}

/**
 * The environment pyright reads (CODE_GRAPH.md, "Which environment"): a virtual environment's
 * folder, whose packages are read from disk; the Python on the PATH, asked where its packages are;
 * or none, with why.
 */
export type Environment = { folder: string } | { interpreter: string } | { none: string };

/** What the choice of an environment reads, each given so a test can stand in for the machine. */
export type EnvironmentFacts = {
  /** The repo's folder, absolute. */
  root: string;
  /** The folder the project's config names, absolute, as pyright settles it; null when it names none. */
  configured: string | null;
  /** The folders at the top of the repo that hold `pyvenv.cfg`, by name. */
  tops: readonly string[];
  /** The first `python3`, else `python`, on the PATH, or null. */
  pythonOnPath: () => string | null;
  /** Whether git tracks this file itself. */
  tracked: (file: string) => boolean;
};

/** The freshness's start for every case of no environment, which CODE_GRAPH.md's example names. */
export const NO_ENVIRONMENT = "no Python environment found";

/** A path as a reader of the repo knows it: relative to the repo inside it, else as it is. */
const shown = (root: string, file: string): string => (within(root, file) ? path.relative(root, file).split(path.sep).join("/") : file);

/**
 * Which environment, in the page's order: the config's choice, else the one folder at the top of the
 * repo, else the Python on the PATH. A folder the config names that is not there, or several at the
 * top with no config naming one, is none, and the PATH is not looked at: the project chose, or holds
 * several, and a guess could read the wrong packages. An environment in a folder git tracks is not
 * used, and no interpreter there is started, until whether one may be is settled: a folder whose
 * `pyvenv.cfg` git tracks, or a Python on the PATH whose file, as found or as it resolves, git tracks.
 */
export function chooseEnvironment({ root, configured, tops, pythonOnPath, tracked }: EnvironmentFacts): Environment {
  const notTracked = (dir: string, what: string): Environment => (tracked(path.join(dir, ENVIRONMENT_MARK)) ? { none: `${what} is in a folder git tracks, so it is not used` } : { folder: dir });
  if (configured !== null) {
    const named = `the environment the project's config names (${shown(root, configured)})`;
    if (within(configured, root)) return { none: `${named} holds the repo itself` };
    if (!isFolder(configured)) return { none: `${named} is not there` };
    return notTracked(configured, named);
  }
  if (tops.length > 1) return { none: `${tops.length} virtual environments at the top of the repo (${tops.join(", ")}) and no config naming one` };
  if (tops.length === 1) return notTracked(path.join(root, tops[0]!), `the virtual environment ${tops[0]}`);
  const program = pythonOnPath();
  if (program === null) return { none: "no virtual environment at the top of the repo, none the config names, and no python3 or python on the PATH" };
  if (interpreterFiles(program).some(tracked)) return { none: `the Python on the PATH (${program}) is a file git tracks, so it is not started` };
  return { interpreter: program };
}

/** The first `python3`, else `python`, on a search path, as pyright's own host looks (it skips `python3` on Windows). */
export function pythonOn(searchPath: string): string | null {
  const folders = searchPath.split(path.delimiter);
  for (const program of process.platform === "win32" ? ["python"] : ["python3", "python"]) {
    const found = onPath(program, folders);
    if (found !== null) return found;
  }
  return null;
}

/** An interpreter's file as found, and the file it resolves to when it is a link. */
function interpreterFiles(program: string): string[] {
  let resolved = program;
  try {
    resolved = realpathSync(program);
  } catch {
    // Not there to resolve: the file as found is all there is to judge.
  }
  return resolved === program ? [program] : [program, resolved];
}

/**
 * Whether git tracks this file itself, asked from its folder, so a file in a repo that tracks
 * others beside it is not tracked; a file in no repo, or none at all, is not.
 */
export function gitTracks(file: string): boolean {
  const listed = spawnSync("git", ["--literal-pathspecs", "-C", path.dirname(file), "ls-files", "--error-unmatch", "--", path.basename(file)], { encoding: "utf8" });
  return listed.status === 0;
}

/** Whether git tracks a virtual environment: its `pyvenv.cfg`. */
const environmentTracked = (dir: string): boolean => gitTracks(path.join(dir, ENVIRONMENT_MARK));

/** How long the Python on the PATH has to say where its packages are. */
export const ASK_TIMEOUT_MS = 15_000;

/**
 * What the interpreter is asked, as pyright's own host asks it: its import path, the current folder
 * left out, and its prefix, as JSON. pyright 1.1.414's full-access host runs this question with no
 * flag, so the user's site-packages and PYTHONPATH count, and `-I` would drop them; `-P` would keep
 * them but needs Python 3.11. So, like pyright, no flag: the current folder leaves `sys.path` before
 * `json` is imported (`os` and `sys` are loaded at startup, before the current folder joins), and
 * the folder is a fresh empty one, made for the question and removed after, so nothing planted in a
 * shared folder such as /tmp, or in a repo, is ever imported.
 */
const PATHS_SCRIPT = [
  "import os, os.path, sys",
  "normalize = lambda p: os.path.normcase(os.path.normpath(p))",
  "cwd = normalize(os.getcwd())",
  'sys.path[:] = [p for p in sys.path if p != "" and normalize(p) != cwd]',
  "import json",
  "json.dump(dict(path=sys.path, prefix=sys.prefix), sys.stdout)",
].join("\n");

/** Runs an interpreter with arguments: its output, or why it gave none. */
export type RunInterpreter = (program: string, args: readonly string[]) => { stdout: string } | { failed: string };

/** Runs an interpreter in a fresh empty folder of its own, removed once it ends. */
export const runInterpreter: RunInterpreter = (program, args) => {
  const empty = mkdtempSync(path.join(tmpdir(), "code-graph-python-ask-"));
  try {
    const ran = spawnSync(program, args, { cwd: empty, encoding: "utf8", timeout: ASK_TIMEOUT_MS });
    if (ran.error !== undefined) return { failed: ran.error.message };
    if (ran.status !== 0) return { failed: `it exited ${ran.status ?? ran.signal}${ran.stderr.trim() === "" ? "" : `: ${ran.stderr.trim().split("\n").pop()}`}` };
    return { stdout: ran.stdout };
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
};

/**
 * Where an interpreter's packages are: the folders of its import path that are there, and its
 * prefix; or why it did not say. Starting it to ask this is all that is run of it.
 */
export function askPackagePaths(program: string, run: RunInterpreter = runInterpreter): { paths: string[]; prefix: string | null } | { failed: string } {
  const ran = run(program, ["-c", PATHS_SCRIPT]);
  if ("failed" in ran) return ran;
  let said: unknown;
  try {
    said = JSON.parse(ran.stdout);
  } catch {
    return { failed: "its answer is not JSON" };
  }
  const { path: paths, prefix } = (said ?? {}) as { path?: unknown; prefix?: unknown };
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) return { failed: "its answer names no import path" };
  return { paths: paths.map((p) => p.trim()).filter((p) => p !== "" && path.isAbsolute(p) && isFolder(p)), prefix: typeof prefix === "string" ? prefix : null };
}

/**
 * A file or a folder of a place served from memory: the commit, or the standard library's stubs. `addDir`
 * lists a folder served from elsewhere in the folders above it, so pyright, which looks for a
 * folder in its parent's list, finds it.
 */
type Served = { files: ReadonlyMap<string, string>; dirs: ReadonlyMap<string, Set<string>>; addDir(rel: string): void };

function served(files: ReadonlyMap<string, string>): Served {
  const dirs = new Map<string, Set<string>>([["", new Set()]]);
  // Each folder holding a path, up to the top, with that path's name in it.
  const add = (rel: string): void => {
    const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
    let names = dirs.get(dir);
    if (names === undefined) {
      names = new Set();
      dirs.set(dir, names);
      add(dir);
    }
    names.add(path.posix.basename(rel));
  };
  for (const file of files.keys()) add(file);
  const addDir = (rel: string): void => {
    if (!dirs.has(rel)) dirs.set(rel, new Set());
    add(rel);
  };
  return { files, dirs, addDir };
}

/** No place: a folder pyright believes it runs in, whose files it is never given. */
const NOWHERE: Served = { files: new Map(), dirs: new Map(), addDir: () => {} };

/** Whether a folder is on disk. */
function isFolder(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a path is a folder or inside it. */
const within = (dir: string, file: string): boolean => file === dir || file.startsWith(`${dir}${path.sep}`);

const notFound = (file: string): Error => Object.assign(new Error(`ENOENT: no such file or directory, '${file}'`), { code: "ENOENT" });

const statOf = (isFile: boolean, size: number): Stats =>
  ({
    isFile: () => isFile,
    isDirectory: () => !isFile,
    isSymbolicLink: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    size,
    mtimeMs: 0,
    ctimeMs: 0,
    mtime: new Date(0),
    ctime: new Date(0),
  }) as unknown as Stats;

const entryOf = (name: string, isFile: boolean): Dirent => ({ name, isFile: () => isFile, isDirectory: () => !isFile, isSymbolicLink: () => false }) as unknown as Dirent;

/**
 * pyright's file system for one commit: the repo's files from the commit, the standard library's
 * stubs from memory, and everything else, the environment pyright is set up with included, from disk.
 * `environment()` is that environment's folder, an absolute path, or null for none.
 */
function commitFileSystem(real: FileSystem, root: string, commit: Served, environment: () => string | null, stdlib: Served): FileSystem {
  const placeOf = (uri: Uri): { place: Served; rel: string } | null => {
    const file = uri.getFilePath();
    if (file === TYPESHED_ROOT || file.startsWith(`${TYPESHED_ROOT}/`)) return { place: stdlib, rel: path.posix.relative(TYPESHED_ROOT, file) };
    if (file === PYRIGHT_DIR || file.startsWith(`${PYRIGHT_DIR}/`)) return { place: NOWHERE, rel: "" };
    const envDir = environment();
    if (envDir !== null && within(envDir, file)) return null;
    if (within(root, file)) return { place: commit, rel: path.relative(root, file).split(path.sep).join("/") };
    return null;
  };
  const text = (uri: Uri): string => {
    const at = placeOf(uri)!;
    const found = at.place.files.get(at.rel);
    if (found === undefined) throw notFound(uri.getFilePath());
    return found;
  };
  const own: FileSystem = {
    existsSync: (uri: Uri) => {
      const at = placeOf(uri);
      return at === null ? real.existsSync(uri) : at.place.files.has(at.rel) || at.place.dirs.has(at.rel);
    },
    statSync: (uri: Uri) => {
      const at = placeOf(uri);
      if (at === null) return real.statSync(uri);
      const file = at.place.files.get(at.rel);
      if (file !== undefined) return statOf(true, file.length);
      if (at.place.dirs.has(at.rel)) return statOf(false, 0);
      throw notFound(uri.getFilePath());
    },
    readdirEntriesSync: (uri: Uri) => {
      const at = placeOf(uri);
      if (at === null) return real.readdirEntriesSync(uri);
      const names = at.place.dirs.get(at.rel);
      if (names === undefined) throw notFound(uri.getFilePath());
      return [...names].sort().map((name) => entryOf(name, at.place.files.has(at.rel === "" ? name : `${at.rel}/${name}`)));
    },
    readdirSync: (uri: Uri) => own.readdirEntriesSync(uri).map((e) => e.name),
    readFileSync: (uri: Uri, encoding?: BufferEncoding | null) => {
      if (placeOf(uri) === null) return real.readFileSync(uri, encoding);
      const found = text(uri);
      return encoding ? found : Buffer.from(found, "utf8");
    },
    readFile: async (uri: Uri) => (placeOf(uri) === null ? real.readFile(uri) : Buffer.from(text(uri), "utf8")),
    readFileText: async (uri: Uri, encoding?: BufferEncoding) => (placeOf(uri) === null ? real.readFileText(uri, encoding) : text(uri)),
    realpathSync: (uri: Uri) => (placeOf(uri) === null ? real.realpathSync(uri) : uri),
    realCasePath: (uri: Uri) => (placeOf(uri) === null ? real.realCasePath(uri) : uri),
  };
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(own, prop)) return own[prop as keyof FileSystem];
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * pyright's answers for the graph's calls, one per call, in order; or, with no Python environment, why
 * it gives none. Its answers for the accesses of fields (fields.ts) go to `accessed`.
 */
function answerCalls(
  { part, stdlib: stdlibFiles }: Pyright,
  repoDir: string,
  input: ToolInput,
  readFrom: (places: readonly string[]) => void,
  machine: Machine,
  modules: readonly PythonModule[],
  accessed: (answers: readonly AccessAnswer[]) => void = () => {},
): ToolAnswer[] | { unavailable: string } {
  const root = path.resolve(repoDir);
  const tops = topEnvironments(root);
  const { AnalyzerService } = part("AnalyzerService");
  const { CommandLineOptions } = part("CommandLineOptions");
  const { ConfigOptions } = part("ConfigOptions");
  const { createServiceProvider } = part("createServiceProvider");
  const { PyrightFileSystem } = part("PyrightFileSystem");
  const { createFromRealFileSystem, RealTempFile } = part("createFromRealFileSystem");
  const { NoAccessHost } = part("NoAccessHost");
  const { NullConsole } = part("NullConsole");
  const { Uri } = part("Uri");
  const { CacheManager } = part("CacheManager");

  const console = new NullConsole();
  const tempFile = new RealTempFile();
  // The repo's files and its settings, each from the commit.
  const commit = served(new Map([...input.configs, ...input.files]));
  // The environment pyright is set up with, known once it has read the project's config.
  let environment: string | null = null;
  const fs = new PyrightFileSystem(commitFileSystem(createFromRealFileSystem(tempFile, console), root, commit, () => environment, served(stdlibFiles)));
  // pyright measures its memory to drop what it has read when the heap runs high; the measure is
  // slow under Bun, and one program over one commit is read once, so it is not taken.
  const cacheManager = new CacheManager();
  cacheManager.pauseTracking();
  const services = createServiceProvider(fs, console, tempFile, cacheManager);
  const rootUri = Uri.file(root, services);
  const configOptions = new ConfigOptions(rootUri);
  // pyright asks its host for the interpreter's paths, and its own host runs Python to answer. This
  // one runs nothing: it gives the paths the Python on the PATH gave askPackagePaths, if that is
  // the environment, and none otherwise.
  const answered: { paths: Uri[]; prefix: Uri | undefined } = { paths: [], prefix: undefined };
  const AnsweredHost = class extends NoAccessHost {
    getPythonSearchPaths() {
      return answered;
    }
  };
  const service = new AnalyzerService("code-graph", services, {
    console,
    hostFactory: () => new AnsweredHost(),
    configOptions,
    skipScanningUserFiles: true,
    shouldRunAnalysis: () => false,
  });
  try {
    const options = new CommandLineOptions(root, false);
    // Where the language server looks for a `src` layout, it looks here too.
    options.configSettings.autoSearchPaths = true;
    service.setOptions(options);
    // The folder pyright's settings now name, the config's own choice, read as pyright reads it.
    const settled = service.getConfigOptions();
    const configured = settled.venvPath !== undefined && settled.venv !== undefined ? settled.venvPath.resolvePaths(settled.venv).getFilePath() : null;
    // One the config names is watched for even while it is not there or not used.
    if (configured !== null && !within(configured, root)) readFrom([configured]);
    const chosen = chooseEnvironment({ root, configured, tops, pythonOnPath: machine.pythonOnPath, tracked: machine.tracked });
    if ("none" in chosen) return { unavailable: `${NO_ENVIRONMENT}: ${chosen.none}` };
    if ("interpreter" in chosen) {
      const asked = machine.askPackagePaths(chosen.interpreter);
      if ("failed" in asked) return { unavailable: `${NO_ENVIRONMENT}: the Python on the PATH (${chosen.interpreter}) did not say where its packages are (${asked.failed})` };
      readFrom([chosen.interpreter, ...asked.paths]);
      answered.paths = asked.paths.map((p) => Uri.file(p, services));
      answered.prefix = asked.prefix === null ? undefined : Uri.file(asked.prefix, services);
    } else if (configured === null) {
      // The one folder at the top: pyright takes it as the config's `venv` and `venvPath` would be.
      // Where the config gives no `venv`, pyright keeps the one its settings hold now.
      readFrom([chosen.folder]);
      settled.venv = path.basename(chosen.folder);
      options.languageServerSettings.venvPath = root;
    }
    // The environment pyright is set up with is served from disk, before it reads any import.
    environment = "folder" in chosen ? chosen.folder : null;
    // An environment inside the repo is listed in its folder, and its files are not the repo's.
    const envRel = environment !== null && within(root, environment) ? path.relative(root, environment).split(path.sep).join("/") : null;
    if (envRel !== null) commit.addDir(envRel);
    // pyright looked for the environment as it read its settings, before it was served or its
    // paths were asked, and keeps what it saw; its settings read again, it finds the packages.
    service.setOptions(options);
    const program = service.backgroundAnalysisProgram.program;
    const facts = pythonFacts({ part, program, root, services, commitFiles: commit.files, envRel }, input);
    // Each file is opened, as an editor opens it: pyright keeps an open file's tokens, which each
    // question reads, where it would read a closed file anew for each.
    for (const [file, text] of input.files) program.setFileOpened(facts.uriOf(file), 1, text);

    // Each module gives its part before any call is asked (modules/contract.ts): the copies of files
    // pyright then reads, and the rules it adds, which take their places in the rules' lists.
    const modulePart = moduleContributions(modules, { files: input.files, facts, configs: input.configs });
    const { overlays } = modulePart;
    const mustRules = mustEdgeRules(modulePart.mustEdgeRules);
    const mayRules = mayEdgeRules(modulePart.mayEdgeRules);

    /**
     * The names a call written at a name may be recorded by: that name, and the name an import
     * under a new name brings in under it (`from m import f as g`; `g()` calls `f`).
     */
    const originals = new Map<string, Map<string, string>>();
    const originalsOf = (file: string, tree: ParseNode): Map<string, string> => {
      const known = originals.get(file);
      if (known !== undefined) return known;
      const out = new Map<string, string>();
      const visit = (n: ParseNode): void => {
        if (n.nodeType === NODE.ImportFromAs && n.d.alias !== undefined) out.set(n.d.alias.d.value, n.d.name.d.value);
        for (const value of Object.values(n.d ?? {})) {
          for (const child of Array.isArray(value) ? value : [value]) if (child !== null && typeof child === "object" && typeof child.nodeType === "number" && child.parent === n) visit(child);
        }
      };
      visit(tree);
      originals.set(file, out);
      return out;
    };

    /**
     * The named symbol the call being answered is written in (enclosingNamedDef), by its node; null
     * when it is written in none. It is set before each call is answered, for the rules' usedNode.
     */
    let callOwner: number | null = null;
    const ownerOf = (uri: Uri, name: ParseNode): number | null => {
      const owner = enclosingNamedDef(name);
      return owner === null ? null : facts.nodeNamed(uri, owner.d.name as ParseNode);
    };
    /** A call of `callee`, the name `name` or an attribute ending in it, with the declarations pyright's definition gives the name. */
    const namedCall = (file: string, uri: Uri, name: ParseNode, callee: ParseNode, site: ParseNode | null): NamedCall => ({
      kind: "named",
      file,
      uri,
      name,
      callee,
      decls: facts.definitionsAt(uri, facts.positionAt(uri, name.start)),
      site,
    });
    /**
     * A call's answer by the rules (rules/registry.ts): each must edge rule in the registry's order
     * reads the answer so far, unresolved before any, and a final rule's answer ends the walk; then
     * each may edge rule of the "each call" pass adds its candidates as may edges.
     */
    const answerByRules = (call: PythonCall): ToolAnswer => {
      let answer: ToolAnswer = UNRESOLVED;
      for (const rule of mustRules) {
        const given = rule.answer(call, answer, ctx);
        if (given === NOT_MINE) continue;
        if (rule.final) return given;
        answer = given;
      }
      for (const rule of mayRules) if (rule.pass === "each call") answer = withMayEdges(answer, rule, rule.candidates(call, answer, ctx, []));
      return answer;
    };
    const ctx = ruleContext({
      facts,
      input,
      callOwner: () => callOwner,
      // An expression read as if it were called where it is written, by the named symbol it is written in.
      answerAt: (file, uri, name, callee) => {
        callOwner = ownerOf(uri, name);
        return answerByRules(namedCall(file, uri, name, callee, null));
      },
    });

    /**
     * pyright's answer for one call. It names what is written at a position; it answers for the
     * call asked only when a name is written there and that name is what the call calls, alone or
     * after a dot. Another call there, one whose callee is no name such as `f()()` or `h[k]()`, is
     * not the one it answers for: that is unresolved, but for what a rule proves of a call recorded
     * by its callee's text, such as a called construction `C(…)(x)` or a call of what a function
     * proven to return a nested def returned, `f(…)(x)`.
     */
    /** Each call answerOf found written as a call of a name or an attribute, with its callee and its site: the call, or a bare decorator. */
    const calledSites = new Map<number, NamedCall & { site: ParseNode }>();
    /** Each call of a call's result, `f(…)(x)`, with its inner call as its callee and the outer call as its site: listed for the "every call" pass, never asked for its candidates. */
    const chainedSites = new Map<number, Answered["call"]>();
    /** Each call the rules were asked, by its place: what reason.ts reads once every rule has answered. */
    const asked = new Map<number, PythonCall>();
    const answerOf = (call: ToolCall, index: number): ToolAnswer => {
      const uri = facts.uriOf(call.path);
      const tree = facts.tree(call.path);
      if (tree === undefined) return UNRESOLVED;
      // In a file a module gives pyright a copy of, the call is where the copy moved it.
      const pos = overlays.get(call.path)?.toOverlay(call.pos) ?? call.pos;
      const name = facts.nodeAt(tree, pos);
      if (name === undefined || name.nodeType !== NODE.Name || name.start !== pos) return UNRESOLVED;
      const written = name.d.value as string;
      callOwner = ownerOf(uri, name);
      if (call.name !== written && originalsOf(call.path, tree).get(written) !== call.name) {
        // A call whose callee is no name is recorded at its callee's start by its callee's text.
        const chained = innerCallOf(facts.text(uri) as string, name, call.name);
        if (chained !== null) chainedSites.set(index, { file: call.path, uri, callee: chained.inner, site: chained.inner.parent! });
        const text: PythonCall = { kind: "text", file: call.path, uri, name, recorded: call.name };
        asked.set(index, text);
        return answerByRules(text);
      }
      const parent = name.parent;
      // What is called: the name, or the attribute it ends; and where: a written call of it, or a bare
      // decorator `@expr`, which Python calls with the def or class below (CODE_GRAPH.md, "What a call site is").
      const callee = parent?.nodeType === NODE.MemberAccess && parent.d.member === name ? parent : name;
      const site = callee.parent;
      const called = (site?.nodeType === NODE.Call && site.d.leftExpr === callee) || (site?.nodeType === FIXTURE_NODE.Decorator && site.d.expr === callee);
      if (!called) return UNRESOLVED;
      const named = { ...namedCall(call.path, uri, name, callee, site!), site: site! };
      calledSites.set(index, named);
      asked.set(index, named);
      return answerByRules(named);
    };

    const beforePass = input.calls.map(answerOf);
    // The "every call" pass reads every call site with its answer, once all are answered, in rounds
    // to its least fixed point (rules/contract.ts, MayEdgeRule). Each round reads only what the round
    // before left, never what it adds itself, so the order calls are listed in does not change it.
    const everyCall = mayRules.filter((rule) => rule.pass === "every call");
    let answers = beforePass;
    let called: (readonly MayCandidate[])[] = answers.map(() => []);
    for (let round = 0; round < MAX_EVERY_CALL_ROUNDS && everyCall.length > 0; round++) {
      const answered: Answered[] = [];
      answers.forEach((answer, index) => {
        const call = calledSites.get(index) ?? chainedSites.get(index);
        if (call !== undefined) answered.push({ call, answer, called: called[index]! });
      });
      let added = false;
      const nextCalled = called.map((c) => [...c]);
      answers = answers.map((answer, index) => {
        const call = calledSites.get(index);
        if (call === undefined) return answer;
        let soFar = beforePass[index]!;
        let grown = answer;
        for (const rule of everyCall) {
          const candidates = rule.candidates(call, soFar, ctx, answered);
          soFar = withMayEdges(soFar, rule, candidates);
          const more = withMayEdges(grown, rule, candidates);
          if (mayEdgeCount(more) > mayEdgeCount(grown)) added = true;
          grown = more;
          const runs = nextCalled[index]!;
          for (const candidate of candidates) {
            if (candidate.called === null || runs.some((c) => c.node === candidate.node && c.called?.value === candidate.called?.value)) continue;
            runs.push(candidate);
            added = true;
          }
        }
        return grown;
      });
      called = nextCalled;
      if (!added) break;
    }
    // Each access of a field is answered from pyright's definition of its name, where the module's copy of its file moved it.
    accessed(answerAccesses(facts, input, (file, offset) => overlays.get(file)?.toOverlay(offset) ?? offset));
    // Each call left unresolved says why, from pyright's facts at it (reason.ts), once no rule reads its answer.
    return answers.map((answer, index) => {
      if (!("state" in answer) || answer.state !== "unresolved") return answer;
      const reason = unresolvedReason(facts, asked.get(index));
      return reason === undefined ? answer : { ...answer, reason };
    });
  } finally {
    service.dispose();
  }
}

/**
 * pyright, the type-based tool for Python, with these modules (modules/registry.ts): a test gives
 * its own; the graph's tool is `pyright`, with the registry's.
 */
export function pyrightWith(modules: readonly PythonModule[]): LanguageTool {
  const moduleConfigs = moduleConfigFiles(modules);
  return {
    name: "pyright",
    // code-graph's pinned copy, in its tools folder, installed on ask; never the user's.
    copy: { library: "pyright", what: "pyright", holds: PYRIGHT_HOLDS, release: PYRIGHT_PIN },
    reads: (file: string) => file.endsWith(STUB_EXTENSION) || SETTINGS_FILES.has(path.posix.basename(file)) || moduleConfigs.has(file),
    async open(repoDir: string, found: FoundCopy, _loadParsers, copyPlaces: CopyPlaces = machinePlaces()): Promise<OpenedTool> {
      const copy = await pyrightAt(found.path);
      if ("unavailable" in copy) return copy;
      // The Python on the PATH is asked where its packages are once per open.
      const asked = new Map<string, ReturnType<typeof askPackagePaths>>();
      const machine: Machine = {
        pythonOnPath: () => pythonOn(copyPlaces.searchPath),
        tracked: gitTracks,
        askPackagePaths: (program) => {
          const known = asked.get(program) ?? askPackagePaths(program);
          asked.set(program, known);
          return known;
        },
      };
      return {
        answer: (input: ToolInput, _note: (text: string) => void, readFrom: (places: readonly string[]) => void, _made, accessed) => answerCalls(copy, repoDir, input, readFrom, machine, modules, accessed),
      };
    },
    // The find order gives pyright's copy and its version. What decides the environment besides the
    // commit: which folders at the top of the repo are environments and whether git tracks each, and,
    // when no folder decides, the Python on the PATH, so a layer built with none, or with another, is
    // stale once that changes. Then what the environment read installs, at the places it read.
    builtWith(repoDir: string, places: readonly string[], _found, copyPlaces: CopyPlaces = machinePlaces()): BuiltWith {
      const root = path.resolve(repoDir);
      const tops = topEnvironments(root).map((name) => (environmentTracked(path.join(root, name)) ? `${name} (tracked)` : name));
      // The PATH decides only with no folder at the top and none the config names: places then are
      // none, or the interpreter it found and the folders it named.
      const pathDecides = tops.length === 0 && (places.length === 0 || places.some(isFile));
      const onPathNow = pathDecides ? [`python on the PATH: ${pythonOn(copyPlaces.searchPath) ?? "none"}`] : [];
      return { packages: [`environments: ${tops.join(" ")}`, ...onPathNow, ...places.map(installedAt)].join("\n") };
    },
  };
}

/** pyright, the type-based tool for Python, with the registry's modules. */
export const pyright: LanguageTool = pyrightWith(PYTHON_MODULES);

/** What answerCalls reads of the machine beyond the commit and the repo's folder, for choosing and asking the environment. */
type Machine = { pythonOnPath: () => string | null; tracked: (file: string) => boolean; askPackagePaths: (program: string) => ReturnType<typeof askPackagePaths> };

/** Whether a path is a file on disk. */
function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * What one place read says is installed: an interpreter by the program it is, a virtual
 * environment by its packages and whether git tracks it, a folder of an interpreter's import path
 * by its entries, and a place that is not there as having none.
 */
function installedAt(place: string): string {
  if (isFile(place)) return `${place}: interpreter ${realpathSync(place)}`;
  if (isFolder(place) && sitePackagesOf(place).length === 0 && !existsSync(path.join(place, ENVIRONMENT_MARK))) return `${place}: ${readdirSync(place).sort().join(" ")}`;
  return `${installedIn(place)}${isFolder(place) && environmentTracked(place) ? " (tracked)" : ""}`;
}

/**
 * The folders of a virtual environment that hold its installed packages: `site-packages` under
 * `lib/<python>` (`lib64` too) on POSIX and under `Lib` on Windows, as Python's install schemes lay
 * a virtual environment out (sysconfig, "venv").
 */
function sitePackagesOf(environment: string): string[] {
  const out: string[] = [];
  for (const lib of ["lib", "lib64", "Lib"]) {
    const dir = path.join(environment, lib);
    if (isFolder(path.join(dir, SITE_PACKAGES))) out.push(path.join(dir, SITE_PACKAGES));
    let inner: string[];
    try {
      inner = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of inner) if (isFolder(path.join(dir, name, SITE_PACKAGES))) out.push(path.join(dir, name, SITE_PACKAGES));
  }
  return out;
}

/**
 * What an environment has installed: the entries of each of its `site-packages` folders, each
 * package, module and record of an installed project (a `.dist-info` folder named for the project
 * and its version, PyPA "Recording installed projects"). An environment that is not there has none.
 */
function installedIn(environment: string): string {
  const each = sitePackagesOf(environment).map((dir) => `${dir}: ${readdirSync(dir).sort().join(" ")}`);
  return `${environment}: ${each.length === 0 ? "none" : each.join("; ")}`;
}
