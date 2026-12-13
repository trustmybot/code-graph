// code-graph's board labels, kept in .github/labels.toml: this regenerates docs/LABELS.md's
// canonical tables from the file, checks the page against it, and makes GitHub's labels on
// trustmybot/code-graph match it. Ported from trustmybot/tmb's scripts/labels.ts (trustmybot/tmb#435).
//
//   bun scripts/labels.ts --write            rewrite the page's tables between their markers
//   bun scripts/labels.ts --check            exit 1 when the page differs from the file
//   bun scripts/labels.ts --sync [--prune]   create and edit GitHub's labels; delete extras only with --prune
//
// The file is TOML, read with Bun's built-in parser; code-graph takes no TOML package.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Label = { name: string; description: string; color: string };
export type LabelGroup = { name: string; title: string; atLeast: number | null; atMost: number | null; note: string | null; labels: Label[] };
export type LabelsFile = { groups: LabelGroup[]; mapping: Record<string, string> };

export const ROOT = join(import.meta.dir, "..");
export const LABELS_FILE = join(ROOT, ".github", "labels.toml");
export const LABELS_PAGE = join(ROOT, "docs", "LABELS.md");
export const BOARD_REPO = "trustmybot/code-graph";

const NAME_PART = /^[a-z0-9][a-z0-9-]*$/;
const COLOR = /^[0-9a-f]{6}$/;

function fail(where: string, rule: string): never {
  throw new Error(`.github/labels.toml: ${where} ${rule}`);
}

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, where: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.trim() === "") fail(where, "must be a non-empty text when set");
  return value;
}

function optionalCount(value: unknown, where: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) fail(where, "must be a whole number, 0 or more, when set");
  return value;
}

/** The labels file read and checked: every rule it breaks is named with the entry that breaks it. */
export function parseLabelsFile(text: string): LabelsFile {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (error) {
    fail("does not parse as TOML:", (error as Error).message);
  }
  if (!isTable(raw) || !isTable(raw.groups)) fail("groups", "must be a table of groups");
  const allNames = new Set<string>();
  const groups = Object.entries(raw.groups).map(([groupName, group]): LabelGroup => {
    const where = `groups.${groupName}`;
    if (!NAME_PART.test(groupName)) fail(where, "must be lower case with no spaces");
    if (!isTable(group)) fail(where, "must be a table");
    const title = optionalText(group.title, `${where}.title`);
    if (title === null) fail(`${where}.title`, "is required: it is the page's heading");
    const atLeast = optionalCount(group.at_least, `${where}.at_least`);
    const atMost = optionalCount(group.at_most, `${where}.at_most`);
    if (atMost === 0) fail(`${where}.at_most`, "must be 1 or more");
    if (atLeast !== null && atMost !== null && atLeast > atMost) fail(where, "has at_least above at_most");
    if (!isTable(group.labels) || Object.keys(group.labels).length === 0) fail(`${where}.labels`, "must hold one label or more");
    const labels = Object.entries(group.labels).map(([name, label]): Label => {
      const at = `${where}.labels."${name}"`;
      const [prefix, value, ...rest] = name.split("/");
      if (prefix !== groupName || value === undefined || rest.length > 0 || !NAME_PART.test(value)) fail(at, `must be written ${groupName}/<value>, lower case with no spaces`);
      if (allNames.has(name)) fail(at, "is listed twice");
      allNames.add(name);
      if (!isTable(label)) fail(at, "must be a table with a description and a color");
      const description = optionalText(label.description, `${at}.description`);
      if (description === null) fail(`${at}.description`, "is required");
      if (typeof label.color !== "string" || !COLOR.test(label.color)) fail(`${at}.color`, "must be six lower-case hex digits, such as d73a4a");
      return { name, description, color: label.color };
    });
    return { name: groupName, title, atLeast, atMost, note: optionalText(group.note, `${where}.note`), labels };
  });
  const mapping: Record<string, string> = {};
  if (raw.mapping !== undefined) {
    if (!isTable(raw.mapping)) fail("mapping", "must be a table");
    for (const [from, to] of Object.entries(raw.mapping)) {
      if (typeof to !== "string" || !allNames.has(to)) fail(`mapping."${from}"`, `must name a label in the file, got ${JSON.stringify(to)}`);
      mapping[from] = to;
    }
  }
  return { groups, mapping };
}

export function readLabelsFile(path = LABELS_FILE): LabelsFile {
  return parseLabelsFile(readFileSync(path, "utf8"));
}

/** Every label in the file, in its order. */
export function allLabels(file: LabelsFile): Label[] {
  return file.groups.flatMap((group) => group.labels);
}

function countRule(group: LabelGroup): string {
  const { atLeast, atMost } = group;
  if (atLeast !== null && atLeast > 0 && atLeast === atMost) return atLeast === 1 ? "exactly one" : `exactly ${atLeast}`;
  if (atLeast !== null && atLeast > 0) return atMost === null ? `${atLeast} or more` : `${atLeast} to ${atMost}`;
  if (atMost !== null) return atMost === 1 ? "at most one" : `at most ${atMost}`;
  return "optional";
}

/** `text` as one Markdown table cell: a backslash and a pipe escaped, so neither ends the cell nor escapes the next character. */
const cell = (text: string): string => text.replace(/[\\|]/g, "\\$&");

/** One group's section of the page: its heading, its note and its table. */
export function groupSection(group: LabelGroup): string {
  const lines = [`### ${group.title} — ${countRule(group)}`, ""];
  if (group.note !== null) lines.push(group.note, "");
  lines.push("| Label | Means |", "|---|---|");
  for (const label of group.labels) lines.push(`| \`${label.name}\` | ${cell(label.description)} |`);
  return lines.join("\n");
}

const BLOCK = /<!-- labels\.toml group=([a-z0-9-]+) -->\n[\s\S]*?<!-- \/labels\.toml -->/g;

/**
 * The page with each group's section rewritten from the file, between its markers
 * `<!-- labels.toml group=<name> -->` and `<!-- /labels.toml -->`. Throws when a group has no
 * markers on the page, or the page has markers for a group the file lacks.
 */
export function renderPage(page: string, file: LabelsFile): string {
  const byName = new Map(file.groups.map((group) => [group.name, group]));
  const seen = new Set<string>();
  const rendered = page.replace(BLOCK, (_block, name: string) => {
    const group = byName.get(name);
    if (group === undefined) throw new Error(`LABELS.md has markers for group ${name}, which .github/labels.toml lacks; remove them or add the group`);
    seen.add(name);
    return `<!-- labels.toml group=${name} -->\n${groupSection(group)}\n<!-- /labels.toml -->`;
  });
  const missing = file.groups.filter((group) => !seen.has(group.name)).map((group) => group.name);
  if (missing.length > 0) throw new Error(`LABELS.md has no markers for group ${missing.join(", ")}; add <!-- labels.toml group=<name> --> and <!-- /labels.toml --> where its table goes`);
  return rendered;
}

/** Runs gh with these arguments; the tests pass a stub. */
export type Gh = (args: string[]) => { status: number; stdout: string; stderr: string };

export const realGh: Gh = (args) => {
  const result = spawnSync("gh", args, { encoding: "utf8", timeout: 60_000 });
  if (result.error) return { status: 1, stdout: "", stderr: result.error.message };
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
};

function runGh(gh: Gh, args: string[]): string {
  const result = gh(args);
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")} failed (exit ${result.status}): ${result.stderr.trim()}`);
  return result.stdout;
}

export type SyncResult = { created: string[]; edited: string[]; extra: string[]; deleted: string[] };

/**
 * Makes the repo's labels match the file: creates the ones it lacks and edits the ones whose
 * description or color differ, both with `gh label create --force`. A label GitHub has that the
 * file lacks is listed in `extra`, and deleted only when `prune` is set.
 */
export function syncLabels(file: LabelsFile, options: { gh: Gh; repo: string; prune: boolean }): SyncResult {
  const { gh, repo, prune } = options;
  const listed = JSON.parse(runGh(gh, ["label", "list", "--repo", repo, "--limit", "1000", "--json", "name,color,description"])) as {
    name: string;
    color: string;
    description: string;
  }[];
  const onGitHub = new Map(listed.map((label) => [label.name, label]));
  const result: SyncResult = { created: [], edited: [], extra: [], deleted: [] };
  for (const label of allLabels(file)) {
    const current = onGitHub.get(label.name);
    if (current !== undefined && current.color.toLowerCase() === label.color && (current.description ?? "") === label.description) continue;
    runGh(gh, ["label", "create", label.name, "--repo", repo, "--color", label.color, "--description", label.description, "--force"]);
    (current === undefined ? result.created : result.edited).push(label.name);
  }
  const inFile = new Set(allLabels(file).map((label) => label.name));
  result.extra = listed.map((label) => label.name).filter((name) => !inFile.has(name));
  if (prune) {
    for (const name of result.extra) {
      runGh(gh, ["label", "delete", name, "--repo", repo, "--yes"]);
      result.deleted.push(name);
    }
  }
  return result;
}

export type Mode = "write" | "check" | "sync";

/** The command line read: one mode, `--prune` only with `--sync`, and `--repo <owner/name>` for the sync. */
export function parseArgs(argv: string[]): { mode: Mode; prune: boolean; repo: string } {
  const modes = argv.filter((arg) => arg === "--write" || arg === "--check" || arg === "--sync");
  const usage = "usage: bun scripts/labels.ts --write | --check | --sync [--prune] [--repo owner/name]";
  if (modes.length !== 1) throw new Error(`pick one mode; ${usage}`);
  let repo = BOARD_REPO;
  let prune = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === modes[0]) continue;
    if (arg === "--prune") prune = true;
    else if (arg === "--repo" && argv[i + 1] !== undefined) repo = argv[++i]!;
    else throw new Error(`unknown argument ${arg}; ${usage}`);
  }
  const mode = modes[0]!.slice(2) as Mode;
  if (prune && mode !== "sync") throw new Error(`--prune goes only with --sync; ${usage}`);
  return { mode, prune, repo };
}

/** Runs one mode and returns the exit code; what it did is written to `log`. */
export function main(argv: string[], io: { gh?: Gh; log?: (line: string) => void; file?: string; page?: string } = {}): number {
  const log = io.log ?? console.log;
  const pagePath = io.page ?? LABELS_PAGE;
  const { mode, prune, repo } = parseArgs(argv);
  const file = readLabelsFile(io.file ?? LABELS_FILE);
  if (mode === "sync") {
    const result = syncLabels(file, { gh: io.gh ?? realGh, repo, prune });
    log(`Created: ${result.created.join(", ") || "none"}`);
    log(`Edited: ${result.edited.join(", ") || "none"}`);
    if (prune) log(`Deleted: ${result.deleted.join(", ") || "none"}`);
    else log(`On GitHub, not in the file: ${result.extra.join(", ") || "none"}${result.extra.length > 0 ? " (run with --prune to delete them)" : ""}`);
    return 0;
  }
  const page = readFileSync(pagePath, "utf8");
  const rendered = renderPage(page, file);
  if (mode === "write") {
    if (rendered !== page) writeFileSync(pagePath, rendered);
    log(rendered === page ? "LABELS.md already matches .github/labels.toml." : "LABELS.md rewritten from .github/labels.toml.");
    return 0;
  }
  if (rendered === page) {
    log("LABELS.md matches .github/labels.toml.");
    return 0;
  }
  log("LABELS.md differs from .github/labels.toml; run bun scripts/labels.ts --write.");
  return 1;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
}
