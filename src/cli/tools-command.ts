// `code-graph tools`: lists each language tool and whose copy the code graph would use, or that it is
// missing; `code-graph tools install` installs the tools named, or those the indexed code's
// languages miss, into the code-graph state folder (CODE_GRAPH_STATE_DIR when set).
import { existsSync } from "node:fs";
import { baseLanguages, graphDbPath, installTool, LANGUAGES, languageNamed, machinePlaces, missingTools, openGraphDb, toolLine, toolRows } from "../index.ts";
import { indexCommandText, repoTop } from "../read/index.ts";
import { CliError, COMMON_USAGE, type Io, parseCommand, PROGRAM, UsageError, writeJson } from "./io.ts";

export const TOOLS_USAGE = `Usage: ${PROGRAM} tools
       ${PROGRAM} tools install [<language>...]
  tools            list each language tool and whose copy the code graph would use, or that it is missing;
                   installs nothing
  tools install    install the tools of the languages named, or each one the indexed code's languages
                   miss, into the ${PROGRAM} state folder (CODE_GRAPH_STATE_DIR when set): the pinned
                   release, checked against the checksum ${PROGRAM} carries. It installs a tool, never a
                   language
${COMMON_USAGE}`;

export async function toolsCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, {});
  if (values.help) {
    io.out(TOOLS_USAGE);
    return 0;
  }
  const [action, ...languages] = positionals;
  if (action === "install") return installTools(languages, values, io);
  if (action !== undefined) throw new UsageError(`tools takes no arguments but install, got ${positionals.join(" ")}`);
  // Every language with a tool, so the list says what each would be built with before any index.
  const rows = toolRows(LANGUAGES.filter((language) => language.tool !== undefined).map((language) => language.name));
  if (values.json) writeJson(io, rows);
  else io.out(rows.map((row) => toolLine(row)).join("\n"));
  return 0;
}

/** The languages of the repo's indexed code; refused when the repo has no graph yet. */
function indexedLanguages(io: Io, repoOption: string | undefined): string[] {
  const repo = repoTop(io.cwd, repoOption);
  const refusal = new CliError(`no indexed code in ${repo} to read the languages of; run ${indexCommandText(repo, "HEAD", { nameRepo: repoOption !== undefined })}, or name a language: \`${PROGRAM} tools install <language>\``);
  if (!existsSync(graphDbPath(repo))) throw refusal;
  const db = openGraphDb(repo);
  try {
    if (db.query("SELECT 1 FROM layers WHERE layer = 'base'").get() === null) throw refusal;
    return baseLanguages(db);
  } finally {
    db.close();
  }
}

/** What an install did: each tool installed or not, and the lines it says besides. */
type InstallReport = { installed: { tool: string; languages: string[]; path: string }[]; failed: { tool: string; reason: string }[]; notes: string[] };

/** Installs each tool the languages miss; a tool the find order finds a copy of is not installed again, and a language's own command never is. */
async function installTools(named: readonly string[], values: { repo?: string; json?: boolean }, io: Io): Promise<number> {
  for (const name of named) {
    const language = languageNamed(name);
    if (language === null) throw new UsageError(`${name} is not a language ${PROGRAM} reads`);
    const tool = language.tool;
    if (tool !== undefined && "program" in tool.copy && !tool.copy.programInstalls) throw new CliError(`${name}: ${tool.copy.what} is the user's own: ${PROGRAM} installs a tool, never a language`);
  }
  const report: InstallReport = { installed: [], failed: [], notes: [] };
  const toolless = named.filter((name) => languageNamed(name)?.tool === undefined);
  for (const name of toolless) report.notes.push(`${name} has no language tool: it is resolved name-based, and there is nothing to install`);
  const languages = named.length > 0 ? named.filter((name) => !toolless.includes(name)) : indexedLanguages(io, values.repo);
  let failed = false;
  if (languages.length > 0) {
    const install = { places: machinePlaces(), ...io.install };
    const { offers, notes } = missingTools(languages, install.places);
    report.notes.push(...notes);
    failed = notes.length > 0;
    if (offers.length === 0 && notes.length === 0) report.notes.push(`Nothing to install: the find order finds a copy of the tool of ${languages.join(", ")}; \`${PROGRAM} tools\` lists whose`);
    for (const offer of offers) {
      const result = await installTool(offer.copy, install);
      if ("installed" in result) report.installed.push({ tool: offer.tool, languages: offer.languages, path: result.installed });
      else {
        report.failed.push({ tool: offer.tool, reason: result.failed });
        failed = true;
      }
    }
  }
  if (values.json) writeJson(io, report);
  else {
    for (const note of report.notes) io.out(note);
    for (const done of report.installed) io.out(`Installed ${done.tool} for ${done.languages.join(", ")} at ${done.path}`);
  }
  for (const failure of report.failed) io.err(`${PROGRAM}: ${failure.tool} was not installed: ${failure.reason}`);
  return failed ? 1 : 0;
}
