// Checks code-graph's copy of Linguist's rules against Linguist's own samples (CODE_GRAPH.md, "Checked
// against Linguist's own samples", trustmybot/tmb#154): for every sample of the release code-graph carries,
// code-graph must name the sample's language or give no answer. Naming another language is a failure.
// The samples are Linguist's test data: fetched here into a folder outside the repo, never carried
// and never run in `ci`.
//
//   bun scripts/linguist-samples.ts <folder for the samples>
//
// It prints how many samples there are, and how many code-graph names right, gives no answer for, and
// names wrong. Of the samples with no answer, it counts those a module reads all the same because
// it names the sample's ending as its own (CODE_GRAPH.md, edge case 1), and lists those it reads in
// a language other than the sample's. It exits 1 when any is wrong. A sample under
// `filenames/` is named by its file name.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { nativeAddonPath } from "../src/native/index.ts";

/** The Rust build's Linguist and its language modules (rust/core/src/file_choice.rs). */
const addon = createRequire(import.meta.url)(nativeAddonPath()) as {
  fileLanguages(files: [string, string | null][], gitattributes: [string, string][]): string;
  languageModules(): string;
};

/** The release of Linguist code-graph carries, as scripts/linguist.ts recorded it. */
const LINGUIST_RELEASE = JSON.parse(readFileSync(path.join(import.meta.dir, "../src/linguist/data/RELEASE.json"), "utf8")) as { repo: string; tag: string; commit: string };

/** A language module by the fields that choose its files (rust/build/src/languages.rs, Module). */
type Module = { name: string; linguist: string[]; endings: string[]; dialects?: string[] };
const MODULES = JSON.parse(addon.languageModules()) as Module[];
/** The ending a module reads no symbols from: python's `.pyi` stubs (rust/build/src/languages.rs, declarations_only, which the addon does not list). */
const DECLARATIONS_ONLY: Record<string, string> = { python: ".pyi" };

/** A file name's endings, longest first, lowercased (rust/linguist/src/table.rs, extensions_of). */
function endingsOf(relPath: string): string[] {
  const segments = (relPath.split(/[\\/]/).pop() ?? "").toLowerCase().split(".").slice(1);
  return segments.map((_, at) => `.${segments.slice(at).join(".")}`);
}

/** The module that names a path's ending as its own, by its longest ending one names (ending_owner). */
const endingOwner = (relPath: string): Module | undefined => endingsOf(relPath).map((e) => MODULES.find((m) => m.endings.includes(e))).find((m) => m !== undefined);

/** The module that reads a file Linguist names `name`: its language's, or the one whose dialect it is when the file's ending is that module's (module_reading). */
function moduleReading(relPath: string, name: string): Module | undefined {
  const owner = endingOwner(relPath);
  return MODULES.find((m) => m.linguist.includes(name)) ?? (owner?.dialects?.includes(name) ? owner : undefined);
}

/** The module that reads a file Linguist names `languages`, null too for one its module keeps with no symbols (module_of_languages). */
function moduleOfLanguages(relPath: string, languages: readonly string[]): string | null {
  let module: Module | undefined;
  if (languages.length === 1) module = moduleReading(relPath, languages[0]!);
  else {
    const owner = endingOwner(relPath);
    module = owner !== undefined && languages.some((name) => moduleReading(relPath, name)?.name === owner.name) ? owner : undefined;
  }
  if (module === undefined) return null;
  const stub = DECLARATIONS_ONLY[module.name];
  return stub !== undefined && relPath.endsWith(stub) ? null : module.name;
}

/** The languages Linguist's rules name a file, from its name and its text, with no `.gitattributes`. */
const detect = (relPath: string, text: string): string[] => (JSON.parse(addon.fileLanguages([[relPath, text]], [])) as string[][])[0] ?? [];

const [folder] = process.argv.slice(2);
if (!folder) {
  console.error("usage: bun scripts/linguist-samples.ts <folder for the samples>");
  process.exit(2);
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// Linguist's samples at the release code-graph carries, and nothing else of the repo.
if (!existsSync(path.join(folder, ".git"))) {
  spawnSync("mkdir", ["-p", folder]);
  git(folder, "init", "-q");
  git(folder, "remote", "add", "origin", `https://github.com/${LINGUIST_RELEASE.repo}.git`);
  git(folder, "sparse-checkout", "set", "--no-cone", "/samples/");
  git(folder, "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", `refs/tags/${LINGUIST_RELEASE.tag}`);
  git(folder, "checkout", "-q", "FETCH_HEAD");
}
const at = git(folder, "rev-parse", "HEAD^{commit}");
if (at !== LINGUIST_RELEASE.commit) {
  console.error(`${folder} is at ${at}, not Linguist ${LINGUIST_RELEASE.tag} (${LINGUIST_RELEASE.commit})`);
  process.exit(1);
}

// A language's folder is its fs_name when it has one, else its name.
const yaml = Bun.YAML.parse(readFileSync(path.join(import.meta.dir, "../src/linguist/data/languages.yml"), "utf8")) as Record<string, { fs_name?: string }>;
const byFolder = new Map(Object.entries(yaml).map(([name, entry]) => [entry.fs_name ?? name, name]));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

let right = 0;
let none = 0;
let readUndecided = 0;
const wrong: string[] = [];
const misread: string[] = [];
const samples = path.join(folder, "samples");
for (const languageFolder of readdirSync(samples).sort()) {
  const language = byFolder.get(languageFolder);
  if (language === undefined) throw new Error(`no Linguist language has the folder ${languageFolder}`);
  for (const file of files(path.join(samples, languageFolder))) {
    const rel = path.relative(path.join(samples, languageFolder), file);
    // A sample under filenames/ stands for a file of that name; any other keeps its own name.
    const name = rel.startsWith(`filenames${path.sep}`) ? path.basename(file) : rel;
    const text = readFileSync(file, "utf8");
    const found = detect(name, text);
    if (found.length !== 1) {
      none++;
      const module = found.length > 1 ? moduleOfLanguages(name, found) : null;
      if (module !== null) {
        readUndecided++;
        if (moduleReading(name, language)?.name !== module) misread.push(`${path.relative(folder, file)}: read by ${module}, but it is ${language}`);
      }
    } else if (found[0] === language) right++;
    else wrong.push(`${path.relative(folder, file)}: ${found[0]}, not ${language}`);
  }
}
console.log(`Linguist ${LINGUIST_RELEASE.tag} samples: ${right + none + wrong.length}; right ${right}, no answer ${none}, wrong ${wrong.length}`);
console.log(`undecided samples a module reads by its own ending: ${readUndecided}; in a language other than the sample's: ${misread.length}`);
for (const line of wrong) console.log(`  wrong: ${line}`);
for (const line of misread) console.log(`  misread: ${line}`);
process.exit(wrong.length === 0 ? 0 : 1);
