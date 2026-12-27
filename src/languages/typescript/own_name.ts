// A package's import of itself by its own name (Node's documentation, "Self-referencing a package using
// its name"), when the compiler finds no file for it: the package's `exports` or `main` names a file a
// build writes, which the repo does not hold, or names the source under a condition the project's
// options leave out. The import is then of the package's own source, found as name-based resolution
// finds it (rust/resolve/src/import_config.rs): the first target that is a file of the commit, else
// the source a target is built from, by the `rootDir` and `outDir` of the package's configs.
import path from "node:path";
import type TS from "typescript5";
import { systemPath } from "./compiler.ts";

/** A folder a build writes, with the folder of the sources it is written from. */
export type Built = { out: string; root: string };

/** What the lookup reads of the repo, every path absolute. */
export type OwnNameFiles = {
  /** The repo's top folder: no package.json above it is read. */
  root: string;
  readFile(file: string): string | undefined;
  /** The file of the repo a path names, as an import written with that path finds it. */
  fileAt(file: string): string | undefined;
  /** The build folders the configs in `dir` or a folder below it set. */
  builtIn(dir: string): readonly Built[];
};

/** The conditions of `exports` tried first, in order; any other comes after them. */
const CONDITIONS = ["source", "types", "import", "module", "default", "require", "node"];

/** The endings of the files a build writes for a script. */
const BUILT_ENDING = /(?:\.d\.[cm]?ts|\.[cm]?js|\.jsx)$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Every string an `exports` target leads to, in the order they are tried. */
function targetsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(targetsOf);
  if (!isObject(value)) return [];
  const known = CONDITIONS.filter((key) => Object.hasOwn(value, key));
  const others = Object.keys(value).filter((key) => !CONDITIONS.includes(key));
  return [...known, ...others].flatMap((key) => targetsOf(value[key]));
}

/** The targets a package.json gives its subpath, `.` for the package itself; null when it names none. */
function targetsFor(json: Record<string, unknown>, subpath: string): string[] | null {
  const { exports } = json;
  const bySubpath = isObject(exports) && Object.keys(exports).some((key) => key.startsWith("."));
  const given: Record<string, unknown> = bySubpath ? exports : exports === undefined ? {} : { ".": exports };
  if (subpath === ".") return [json["source"], json["types"], json["typings"], given["."], json["module"], json["main"], "index"].flatMap(targetsOf);
  if (Object.hasOwn(given, subpath)) return targetsOf(given[subpath]);
  let best: { before: string; pattern: string; star: string } | null = null;
  for (const pattern of Object.keys(given)) {
    const at = pattern.indexOf("*");
    if (at < 0) continue;
    const before = pattern.slice(0, at);
    const after = pattern.slice(at + 1);
    if (!subpath.startsWith(before) || !subpath.endsWith(after) || subpath.length <= before.length + after.length) continue;
    const longer = best === null || before.length > best.before.length || (before.length === best.before.length && pattern.length > best.pattern.length);
    if (longer) best = { before, pattern, star: subpath.slice(before.length, subpath.length - after.length) };
  }
  const found = best;
  if (found === null) return null;
  const targets = targetsOf(given[found.pattern]).map((target) => target.replaceAll("*", () => found.star));
  // A pattern may name only files a build writes, with no setting that says from what: then the subpath itself is tried.
  return targets.length === 0 ? targets : [...targets, subpath];
}

/** The file of the repo `specifier` names in `from`, when a package that holds `from` has that name. */
export function ownNameFile(files: OwnNameFiles, specifier: string, from: string): string | undefined {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, length).join("/");
  const rest = parts.slice(length).join("/");
  if (name === "" || specifier.startsWith(".") || path.isAbsolute(specifier)) return undefined;
  for (let dir = path.dirname(systemPath(from)); dir === files.root || dir.startsWith(files.root + path.sep); dir = path.dirname(dir)) {
    const text = files.readFile(path.join(dir, "package.json"));
    let json: unknown;
    try {
      json = text === undefined ? undefined : JSON.parse(text);
    } catch {
      // A package.json that cannot be read names no package.
    }
    if (!isObject(json) || json["name"] !== name) continue;
    const targets = (targetsFor(json, rest === "" ? "." : `./${rest}`) ?? [rest]).map((target) => path.join(dir, target));
    for (const target of targets) {
      const file = files.fileAt(target);
      if (file !== undefined) return file;
    }
    for (const target of targets) {
      for (const { out, root } of files.builtIn(dir)) {
        if (!target.startsWith(out + path.sep) || !BUILT_ENDING.test(target)) continue;
        const file = files.fileAt(path.join(root, path.relative(out, target).replace(BUILT_ENDING, "")));
        if (file !== undefined) return file;
      }
    }
    return undefined;
  }
  return undefined;
}

/** Resolves an import as the compiler does, and one it finds no file for by the package's own name. */
export function ownNameResolver(
  ts: typeof TS,
  host: TS.CompilerHost,
  options: TS.CompilerOptions,
  files: OwnNameFiles,
): NonNullable<TS.CompilerHost["resolveModuleNameLiterals"]> {
  const cache = ts.createModuleResolutionCache(files.root, (file) => file, options);
  return (literals, from, redirected, given, source) =>
    literals.map((literal) => {
      const mode = ts.getModeForUsageLocation(source, literal, given);
      const found = ts.resolveModuleName(literal.text, from, given, host, cache, redirected, mode);
      if (found.resolvedModule !== undefined) return found;
      const file = ownNameFile(files, literal.text, from);
      if (file === undefined) return found;
      const extension = /\.d\.[cm]?ts$/.exec(file)?.[0] ?? path.extname(file);
      return { ...found, resolvedModule: { resolvedFileName: file, extension, isExternalLibraryImport: false } };
    });
}
