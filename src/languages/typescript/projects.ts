// The project that owns each file, and its program (trustmybot/tmb#324; CODE_GRAPH.md, "Name-based and
// type-based resolution": type-based resolution follows the project's own configs). A file is resolved under the config
// that owns it, found as the TypeScript compiler's language service finds the project of a file it
// opens (tsserver's default configured project):
// - the nearest folder above the file, up to the repo's top, with a `tsconfig.json`, else a
//   `jsconfig.json`, names the first config tried;
// - a config owns the file when its `files`, `include` and `exclude` take the file in, and no
//   project it references takes it in too, for there the file is that project's source;
// - else a project the config references (`references`), the direct ones first and then theirs,
//   that takes the file in;
// - else, unless the config sets `disableSolutionSearching`, the next config above the config's own
//   folder, tried the same way (TypeScript 5.6, "Search Ancestor Configuration Files for Project
//   Ownership");
// - else no config owns it, and the file is compiled with the compiler's defaults, as the language
//   service's inferred project compiles it: `getDefaultCompilerOptions`, with JavaScript allowed.
// Every config is read and matched by the compiler itself (`getParsedCommandLineOfConfigFile`,
// with its `extends`), never by rules written here.
//
// One program per config that owns a file with calls, and one for the files no config owns. A
// program reads its referenced projects from their source, each of their files resolved under its
// own project's settings, as the language service does ("Build-Free Editing with Project
// References", TypeScript 3.7). The programs share the files they parse through the compiler's
// document registry, which hands one parse to every program whose settings parse and bind a file
// alike; each program's checker answers only for the files its config owns.
//
// An error the compiler throws while a file is parsed or bound costs that file, which every program is
// made without; one it throws while a config is read or a program is made costs that config or
// project (failures.ts).
import path from "node:path";
import type TS from "typescript5";
import { type CommitFiles, commitHost, INSTALLED_DIR, type TypeScriptModule } from "./compiler.ts";
import { errorText, type Failures } from "./failures.ts";
import { type Built, ownNameResolver } from "./own_name.ts";

/** The names of a folder's own config, in the order the compiler's language service looks for them. */
const FOLDER_CONFIGS = ["tsconfig.json", "jsconfig.json"] as const;
/** A config of this name has a folder's other config, a jsconfig.json, beside it to try above it. */
const TS_FOLDER_CONFIG = FOLDER_CONFIGS[0];

/** The version the programs' files are read at: one commit, read once. */
const COMMIT_VERSION = "commit";

/**
 * The compiler's own matching of a config's `include` and `exclude` against a folder tree
 * (`ts.matchFiles`, what `ts.sys.readDirectory` runs on disk). It is not in the compiler's typed
 * surface, so its presence is checked when the programs are made.
 */
type MatchFiles = (
  dir: string,
  extensions: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined,
  useCaseSensitiveFileNames: boolean,
  currentDirectory: string,
  depth: number | undefined,
  entries: (dir: string) => { files: readonly string[]; directories: readonly string[] },
  realpath: (file: string) => string,
) => string[];

/** The compiler's binder, which gives a file its symbols; not in its typed surface, so its presence is checked. */
type Binding = { bindSourceFile?: (file: TS.SourceFile, options: TS.CompilerOptions) => void };

/** A host as the language service gives a program: referenced projects read from their source. */
type ProjectHost = TS.CompilerHost & { useSourceOfProjectReferenceRedirect(): boolean };

/** A program made, with the config that owns its files: null for the files no config owns. */
export type ProjectProgram = { config: string | null; program: TS.Program };

/** The programs of a repo at a commit: the one each file is resolved in. */
export type Projects = {
  /**
   * The program of the project that owns `file`, a path from the repo's top; undefined when none could
   * be made, and for one not there once the run has made its programs anew as often as it may.
   */
  programOf(file: string): TS.Program | undefined;
  /** The config that owns `file`; null when none does. */
  configOf(file: string): string | null;
  /**
   * Forgets every program and every file parsed: the next one asked for is made anew. For after a
   * checker threw, which leaves its own state half written, and the flow graph of the syntax trees the
   * programs share too: so the programs of the other projects go with it. False when there was none.
   */
  startOver(): boolean;
  /** The programs made so far, in the order they were first asked for. */
  programs(): readonly TS.Program[];
  /** Whether a program was made in the run. */
  madeAny(): boolean;
  /** Each program made in the run, one forgotten made once more: for the notes, when no more is asked. */
  everMade(): readonly ProjectProgram[];
};

/**
 * The projects of the repo at the commit, for the files `owned`: each file's owning config found as
 * the compiler finds it, and one program per owner, made when first asked for. What the compiler
 * fails at is recorded in `failures`, whose files are left out of every program.
 */
export function projectsOf(ts: TypeScriptModule, root: string, files: CommitFiles, owned: Iterable<string>, failures: Failures): Projects {
  const matchFiles = (ts as unknown as { matchFiles?: MatchFiles }).matchFiles;
  if (typeof matchFiles !== "function") throw new Error("the TypeScript compiler has no matchFiles to read a config's include");
  const reader = commitHost(ts, root, files, {});

  // The commit's folders, each with the names of its files and folders, as the compiler reads a
  // folder on disk.
  const tree = new Map<string, { files: string[]; directories: Set<string> }>();
  const folder = (dir: string) => {
    let here = tree.get(dir);
    if (here === undefined) {
      here = { files: [], directories: new Set() };
      tree.set(dir, here);
    }
    return here;
  };
  for (const file of files.texts.keys()) {
    const abs = path.join(root, file);
    folder(path.dirname(abs)).files.push(path.basename(abs));
    for (let d = path.dirname(abs); d !== root && d.startsWith(root + path.sep); d = path.dirname(d)) folder(path.dirname(d)).directories.add(path.basename(d));
  }
  const entries = (dir: string) => {
    const here = tree.get(path.resolve(dir));
    return { files: here?.files ?? [], directories: [...(here?.directories ?? [])] };
  };

  // A config reads any file of the commit it names by `extends` or `references`, whatever its name,
  // as the compiler reads it on disk.
  const named = (file: string): string | undefined => {
    const rel = path.relative(root, path.resolve(file));
    return rel.startsWith("..") || path.isAbsolute(rel) ? undefined : files.read?.(rel.split(path.sep).join("/"));
  };
  const readConfig = (file: string): string | undefined => reader.readFile(file) ?? named(file);
  const configHost: TS.ParseConfigFileHost = {
    useCaseSensitiveFileNames: true,
    getCurrentDirectory: () => root,
    fileExists: (file) => reader.fileExists(file) || named(file) !== undefined,
    readFile: readConfig,
    readDirectory: (dir, extensions, excludes, includes, depth) => matchFiles(dir, extensions, excludes, includes, true, root, depth, entries, (file) => file),
    // A config that cannot be read owns no file.
    onUnRecoverableConfigFileDiagnostic: () => {},
  };
  /** A file's path as a note names it: from the repo's top, or whole when it is outside. */
  const shown = (file: string): string => {
    const rel = path.relative(root, file);
    return rel.startsWith("..") || path.isAbsolute(rel) ? file : rel.split(path.sep).join("/");
  };
  // The compiler has one parser and one binder for every file, which clear their state only at a
  // file's end: after an error, an empty file clears it before the next. Not where the error is
  // caught, where the stack may still be nearly full.
  const { bindSourceFile } = ts as unknown as Binding;
  let leftHalfway = false;
  const cleared = (): void => {
    if (!leftHalfway) return;
    const empty = ts.createSourceFile("empty.ts", "", ts.ScriptTarget.ESNext);
    bindSourceFile?.(empty, {});
    leftHalfway = false;
  };
  const extendedConfigCache = new Map<string, TS.ExtendedConfigCacheEntry>();
  const parsed = new Map<string, TS.ParsedCommandLine | null>();
  const parsedConfig = (config: string): TS.ParsedCommandLine | null => {
    const known = parsed.get(config);
    if (known !== undefined) return known;
    let read: TS.ParsedCommandLine | null = null;
    try {
      cleared();
      if (configHost.fileExists(config)) read = ts.getParsedCommandLineOfConfigFile(config, undefined, configHost, extendedConfigCache) ?? null;
    } catch (error) {
      // As a config that cannot be read, it owns no file.
      leftHalfway = true;
      failures.configs.set(shown(config), errorText(error));
    }
    parsed.set(config, read);
    return read;
  };
  const referencesOf = (config: string): string[] => (parsedConfig(config)?.projectReferences ?? []).map((ref) => path.resolve(ts.resolveProjectReferencePath(ref)));

  // The files a config takes in, and those its referenced projects take in, at any depth.
  const takenIn = new Map<string, Set<string>>();
  const filesOf = (config: string): Set<string> => {
    let known = takenIn.get(config);
    if (known === undefined) {
      known = new Set((parsedConfig(config)?.fileNames ?? []).map((f) => path.resolve(f)));
      takenIn.set(config, known);
    }
    return known;
  };
  const referenced = new Map<string, Set<string>>();
  const referencedFilesOf = (config: string): Set<string> => {
    let known = referenced.get(config);
    if (known !== undefined) return known;
    known = new Set();
    referenced.set(config, known);
    const seen = new Set([config]);
    const queue = referencesOf(config);
    while (queue.length > 0) {
      const ref = queue.shift()!;
      if (seen.has(ref)) continue;
      seen.add(ref);
      for (const f of filesOf(ref)) known.add(f);
      queue.push(...referencesOf(ref));
    }
    return known;
  };
  const owns = (config: string, file: string): boolean => filesOf(config).has(file) && !referencedFilesOf(config).has(file);

  /** The first config in `dir` or a folder above it, up to the repo's top; in `dir`, only `names`. */
  const configFrom = (dir: string, names: readonly string[]): string | null => {
    for (let d = dir, here = names; ; d = path.dirname(d), here = FOLDER_CONFIGS) {
      for (const name of here) if (reader.fileExists(path.join(d, name))) return path.join(d, name);
      if (d === root || !d.startsWith(root + path.sep) || path.basename(d) === INSTALLED_DIR) return null;
    }
  };

  /** A config that owns the file: this one, else one it references, the direct ones first. */
  const ownerUnder = (config: string, file: string, seen: Set<string>): string | null => {
    if (!seen.has(config)) {
      seen.add(config);
      if (owns(config, file)) return config;
    }
    let level = [config];
    while (level.length > 0) {
      const next: string[] = [];
      for (const parent of level) {
        for (const ref of referencesOf(parent)) {
          if (seen.has(ref)) continue;
          seen.add(ref);
          if (owns(ref, file)) return ref;
          next.push(ref);
        }
      }
      level = next;
    }
    return null;
  };

  /** The config that owns a file, by its path from the repo's top; null when none does. */
  const ownerOf = (rel: string): string | null => {
    const file = path.join(root, rel);
    const seen = new Set<string>();
    for (let config = configFrom(path.dirname(file), FOLDER_CONFIGS); config !== null; ) {
      const found = ownerUnder(config, file, seen);
      if (found !== null) return found;
      if (parsedConfig(config)?.options.disableSolutionSearching === true) return null;
      config = configFrom(path.dirname(config), path.basename(config).endsWith(TS_FOLDER_CONFIG) ? FOLDER_CONFIGS.slice(1) : []);
    }
    return null;
  };

  const owners = new Map<string, string | null>();
  const unowned: string[] = [];
  for (const rel of owned) {
    const owner = ownerOf(rel);
    owners.set(rel, owner);
    if (owner === null) unowned.push(path.join(root, rel));
  }

  // The build folders each config of the repo sets, read when a package's own name is first looked up.
  let builds: { dir: string; built: Built }[] | null = null;
  const buildsOf = (): { dir: string; built: Built }[] =>
    [...files.texts.keys()]
      .filter((file) => /^[tj]sconfig(\..+)?\.json$/.test(path.posix.basename(file)))
      .flatMap((file) => {
        const config = path.join(root, file);
        const { rootDir, outDir, declarationDir } = parsedConfig(config)?.options ?? {};
        const outs = [outDir, declarationDir].filter((out) => out !== undefined);
        if (rootDir === undefined) return [];
        return outs.map((out) => ({ dir: path.dirname(config), built: { out: path.resolve(out), root: path.resolve(rootDir) } })).filter(({ built }) => built.out !== built.root);
      });
  const builtIn = (dir: string): Built[] => {
    builds ??= buildsOf();
    return builds.filter((b) => b.dir === dir || b.dir.startsWith(dir + path.sep)).map((b) => b.built);
  };

  let registry = ts.createDocumentRegistry(true, root);
  const programs = new Map<string | null, TS.Program>();
  /** The configs a program was made for in the run. */
  const made = new Set<string | null>();
  /** Gives each file of a program its symbols, as its checker does first; false when the compiler failed at one, now left out. */
  const bound = (program: TS.Program): boolean => {
    if (bindSourceFile === undefined) return true;
    const before = failures.files.size;
    for (const file of program.getSourceFiles()) {
      try {
        cleared();
        bindSourceFile(file, program.getCompilerOptions());
      } catch (error) {
        leftHalfway = true;
        failures.files.set(shown(file.fileName), errorText(error));
      }
    }
    return failures.files.size === before;
  };
  const programFor = (config: string | null): TS.Program | undefined => {
    const known = programs.get(config);
    return known !== undefined || failures.projects.has(config) || failures.stopped ? known : make(config);
  };
  const make = (config: string | null): TS.Program | undefined => {
    const project = config === null ? null : parsedConfig(config);
    const options: TS.CompilerOptions = project?.options ?? { ...ts.getDefaultCompilerOptions(), allowJs: true };
    const base = commitHost(ts, root, files, options);
    const lookup: TS.CompilerOptions = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext };
    const fileAt = (file: string): string | undefined => ts.resolveModuleName(file, path.join(root, "package.json"), lookup, base).resolvedModule?.resolvedFileName;
    const host: ProjectHost = {
      ...base,
      resolveModuleNameLiterals: ownNameResolver(ts, base, options, { root, readFile: base.readFile, fileAt, builtIn }),
      useSourceOfProjectReferenceRedirect: () => true,
      getParsedCommandLine: (file) => parsedConfig(path.resolve(file)) ?? undefined,
      getSourceFile: (file, languageVersionOrOptions) => {
        if (failures.files.has(shown(file))) return undefined;
        const text = base.readFile(file);
        if (text === undefined) return undefined;
        try {
          cleared();
          return registry.acquireDocument(file, options, ts.ScriptSnapshot.fromString(text), COMMIT_VERSION, undefined, languageVersionOrOptions);
        } catch (error) {
          leftHalfway = true;
          failures.files.set(shown(file), errorText(error));
          return undefined;
        }
      },
    };
    try {
      // Each time round leaves out at least one more file, and is a fresh start of this program.
      for (;;) {
        const program = ts.createProgram({ rootNames: project?.fileNames ?? unowned, options, projectReferences: project?.projectReferences, host });
        if (!bound(program)) {
          if (failures.stopped) return undefined;
          failures.startedOver([...failures.files.values()].at(-1));
          continue;
        }
        program.getTypeChecker();
        programs.set(config, program);
        made.add(config);
        return program;
      }
    } catch (error) {
      failures.projects.set(config, errorText(error));
      return undefined;
    }
  };

  const configOf = (file: string): string | null => {
    const owner = owners.get(file);
    if (owner === undefined) throw new Error(`${file} was not given to the projects`);
    return owner;
  };
  return {
    programOf: (file) => programFor(configOf(file)),
    configOf,
    startOver: () => {
      const held = programs.size > 0;
      programs.clear();
      registry = ts.createDocumentRegistry(true, root);
      return held;
    },
    programs: () => [...programs.values()],
    madeAny: () => made.size > 0,
    everMade: () =>
      [...made].flatMap((config) => {
        const program = programs.get(config) ?? make(config);
        return program === undefined ? [] : [{ config, program }];
      }),
  };
}
