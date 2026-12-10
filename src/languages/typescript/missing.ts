// The installed packages a project's program could not find (trustmybot/tmb#728). The repo's files
// come from the commit, its installed packages from the `node_modules` folders on disk (tool.ts):
// with those missing, the compiler finds no declaration for a call into them, and the call is
// stored unresolved. This names what is missing, one note per project, from the compiler's own
// module resolution results, never from a count of unresolved calls:
// - a type definition the project's config asks for by `types` that the compiler resolved to no
//   file (the resolution behind its diagnostic "Cannot find type definition file for '…'");
// - a package a file of the project imports that the compiler resolved to no file and to no module
//   declared in code: a specifier that is not relative, not one of the project's path aliases or
//   `baseUrl` paths, not a subpath import (`#…`) and not a package of the repo itself, and whose
//   package folder the resolution did not read a `package.json` in. A package installed without
//   types resolves to its JavaScript file, so it is not missing; a built-in module of the runtime
//   (`node:fs`, `bun:test`) that no installed type package declares is.
// Nothing here changes an answer: it reads the programs the answers were read from.
import path from "node:path";
import type TS from "typescript5";
import { INSTALLED_DIR, type TypeScriptModule } from "./compiler.ts";
import type { ProjectProgram } from "./projects.ts";

/** How many names of each kind the note lists; the rest are counted. */
const NAMES_SHOWN = 3;

/**
 * The resolutions a program keeps (`getAutomaticTypeDirectiveResolutions`, `getResolvedModule`)
 * and a file's specifiers (`imports`) are not in the compiler's typed surface, so their presence is checked before they are read.
 */
type TypeResolution = { resolvedTypeReferenceDirective?: unknown };
type ModuleResolution = { resolvedModule?: unknown; affectingLocations?: readonly string[] };
/** A file's module specifiers, as the compiler collects them (`imports`): imports, exports, `require` and `import(…)`, in types too. */
type WithImports = TS.SourceFile & { imports?: readonly TS.StringLiteralLike[] };
type ResolvingProgram = TS.Program & {
  getAutomaticTypeDirectiveResolutions?: () => { forEach(cb: (value: TypeResolution, key: string) => void): void };
  getResolvedModule?: (file: TS.SourceFile, name: string, mode: TS.ResolutionMode) => ModuleResolution | undefined;
};

/** The package a specifier names: `@scope/name` of a scoped one, else its first part, as `node:fs` of `node:fs/promises`. */
function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

/** Whether a specifier matches a `paths` key: the key itself, or a key with one `*` around it. */
function matchesAlias(specifier: string, key: string): boolean {
  const star = key.indexOf("*");
  if (star < 0) return specifier === key;
  const before = key.slice(0, star);
  const after = key.slice(star + 1);
  return specifier.length >= before.length + after.length && specifier.startsWith(before) && specifier.endsWith(after);
}

/** "1 type definition (a)", "4 packages (a, b, c and 1 more)". */
function counted(names: readonly string[], one: string, many: string): string {
  const shown = names.slice(0, NAMES_SHOWN).join(", ");
  const more = names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : "";
  return `${names.length} ${names.length === 1 ? one : many} (${shown}${more})`;
}

/**
 * One note per project whose program could not find installed packages it needs, naming the project
 * by its config's folder: none for a project that found them all. `files` are the repo's files at the
 * commit by path from its top, its own `package.json` files among them.
 */
export function missingDependencyNotes(ts: TypeScriptModule, root: string, files: ReadonlyMap<string, string>, programs: readonly ProjectProgram[]): string[] {
  const rel = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const ownPackages = new Set<string>();
  for (const [file, text] of files) {
    if (path.posix.basename(file) !== "package.json" || file.split("/").includes(INSTALLED_DIR)) continue;
    try {
      const name = (JSON.parse(text) as { name?: unknown }).name;
      if (typeof name === "string") ownPackages.add(name);
    } catch {
      // A package.json that does not parse names no package of the repo.
    }
  }
  const notes: string[] = [];
  for (const { config, program } of programs) {
    const resolving = program as ResolvingProgram;
    if (typeof resolving.getAutomaticTypeDirectiveResolutions !== "function" || typeof resolving.getResolvedModule !== "function") continue;
    const options = program.getCompilerOptions();
    const types: string[] = [];
    resolving.getAutomaticTypeDirectiveResolutions().forEach((resolution, name) => {
      if (resolution.resolvedTypeReferenceDirective === undefined) types.push(name);
    });
    const baseUrl = options.baseUrl === undefined ? null : rel(options.baseUrl);
    /** Whether a bare specifier can name a file of the repo through `baseUrl`: its first part is a file or folder there. */
    const underBaseUrl = (specifier: string): boolean => {
      if (baseUrl === null) return false;
      const first = path.posix.join(baseUrl, specifier.split("/")[0]!);
      for (const file of files.keys()) if (file === first || file.startsWith(`${first}/`) || file.startsWith(`${first}.`)) return true;
      return false;
    };
    const aliases = Object.keys(options.paths ?? {});
    const checker = program.getTypeChecker();
    const packages = new Set<string>();
    for (const name of program.getRootFileNames()) {
      const sf = program.getSourceFile(name);
      if (sf === undefined || !files.has(rel(sf.fileName))) continue;
      for (const literal of (sf as WithImports).imports ?? []) {
        const specifier = literal.text;
        if (specifier === "" || ts.isExternalModuleNameRelative(specifier) || specifier.startsWith("#")) continue;
        const pkg = packageOf(specifier);
        if (ownPackages.has(pkg) || aliases.some((key) => matchesAlias(specifier, key)) || underBaseUrl(specifier)) continue;
        const resolution = resolving.getResolvedModule(sf, specifier, program.getModeForUsageLocation(sf, literal));
        if (resolution === undefined || resolution.resolvedModule !== undefined) continue;
        // The package's folder is on disk when the resolution read its package.json: it is installed,
        // and what it lacks is not an install.
        const installedAt = `${path.sep}${INSTALLED_DIR}${path.sep}${pkg.split("/").join(path.sep)}${path.sep}package.json`;
        if ((resolution.affectingLocations ?? []).some((place) => path.normalize(place).endsWith(installedAt))) continue;
        // A module declared in code (`declare module "…"`) is found by the checker, not by resolution.
        if (checker.getSymbolAtLocation(literal) !== undefined) continue;
        packages.add(pkg);
      }
    }
    if (types.length === 0 && packages.size === 0) continue;
    const folder = config === null ? "." : rel(path.dirname(config)) || ".";
    const place = folder === "." ? "the repo's top folder" : folder;
    const project = config === null ? "the files no tsconfig owns" : `the project in ${place} (${rel(config)})`;
    const missing = [types.length > 0 ? `${counted(types.sort(), "type definition", "type definitions")} its config asks for` : null, packages.size > 0 ? `${counted([...packages].sort(), "imported package", "imported packages")}` : null]
      .filter((part) => part !== null)
      .join(" and ");
    notes.push(`${project}: ${missing} could not be found, so calls into them are stored unresolved until the project's dependencies are installed`);
  }
  return notes;
}
