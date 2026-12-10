// What a program that embeds the code graph gives the graph's tests: a project's settings (its base
// branch and resolution strategy, the project folder's own or each repo's), and the two reads that
// bring a repo's graph to its base branch's newest commit first. The settings live in this process
// only; the graph files are the package's own, in the project folder's data folder.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { Actor } from "../../src/actor.ts";
import {
  BASE_LAYER,
  baseCommit,
  buildLayer,
  type BuildStats,
  EXTRACTOR_VERSION,
  layerNotRead,
  type LayerRow,
  layerNoteText,
  layerRow,
  openGraphDb,
  type ResolutionStrategy,
  stillBuiltWith,
  TYPE_BASED,
} from "../../src/index.ts";

export type { Actor } from "../../src/actor.ts";
export { graphDbPath, hasNoCommit } from "../../src/index.ts";

/** One repo's settings, inside `repos`. */
type RepoSettings = { base_branch?: string; graph_resolution?: ResolutionStrategy; [other: string]: unknown };

/** A project's settings, by name: `base_branch`, `graph_resolution` and `repos` are read; any other is kept. */
export type Store = { readonly projectDir: string; settings: Map<string, unknown>; close(): void };

export type OpenResult = { ok: true; store: Store } | { ok: false; error: Error };

/** The settings of every project this process opened, by its folder, so a reopened project keeps them. */
const projects = new Map<string, Map<string, unknown>>();

/** Opens a project's settings; with `create`, starts them when the project has none yet. */
export function openProjectStore(projectDir: string, options: { create: boolean }): OpenResult {
  const key = path.resolve(projectDir);
  let settings = projects.get(key);
  if (settings === undefined) {
    // Another process opens a project with none of this process's settings: the defaults hold.
    if (!options.create && !existsSync(key)) return { ok: false, error: new Error(`no project at ${key}`) };
    settings = new Map();
    projects.set(key, settings);
  }
  return { ok: true, store: { projectDir: key, settings, close: () => {} } };
}

/** Sets one setting; true when it changed. The actor is who set it, as a host program records it. */
export function writeSetting(store: Store, _actor: Actor, name: string, value: unknown): boolean {
  const before = JSON.stringify(store.settings.get(name));
  store.settings.set(name, value);
  return before !== JSON.stringify(value);
}

/** The repo a read is for: the project folder (name null), or one repo of `repos` in it. */
type Repo = { name: string | null; dir: string; baseBranch: string | null; strategy: ResolutionStrategy };

/** The default strategy, as the host program's: type-based resolution. */
const DEFAULT_STRATEGY: ResolutionStrategy = TYPE_BASED;

function repoOf(store: Store, projectDir: string, named: string | undefined): Repo {
  const workspace = (store.settings.get("graph_resolution") as ResolutionStrategy | undefined) ?? DEFAULT_STRATEGY;
  const repos = store.settings.get("repos") as Record<string, RepoSettings> | undefined;
  if (repos === undefined) {
    if (named !== undefined) throw new Error(`no repo ${JSON.stringify(named)} in this project`);
    return { name: null, dir: projectDir, baseBranch: (store.settings.get("base_branch") as string | undefined) ?? null, strategy: workspace };
  }
  const names = Object.keys(repos);
  const name = named ?? (names.length === 1 ? names[0]! : null);
  if (name === null) throw new Error(`this workspace has ${names.length} repos (${names.join(", ")}); name the one this works in with repo`);
  const own = repos[name];
  if (own === undefined) throw new Error(`no repo ${JSON.stringify(name)} in this workspace`);
  return { name, dir: path.join(projectDir, name), baseBranch: own.base_branch ?? null, strategy: own.graph_resolution ?? workspace };
}

/** The branch a repo's graph is built from: its setting, else origin's default branch or the current one. */
function baseBranchOf(repo: Repo): string {
  if (repo.baseBranch !== null) return repo.baseBranch;
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repo.dir, encoding: "utf8" });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") throw new Error(`the code graph is built from git, and ${repo.dir} is not a git repository`);
  const current = spawnSync("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd: repo.dir, encoding: "utf8" });
  return current.status === 0 && current.stdout.trim() !== "" ? current.stdout.trim() : "main";
}

function currentBaseCommit(repoDir: string, baseBranch: string): string {
  const commit = baseCommit(repoDir, baseBranch);
  if (commit === null) throw new Error(`the code graph is built from the base branch ${baseBranch}, which has no commit in ${repoDir}`);
  return commit;
}

/** What a read was answered from, and whether it had to bring the graph forward first. */
export type Freshness = {
  baseBranch: string;
  commit: string;
  /** The commit the graph held before this read brought it forward; null when it was at this commit already. */
  broughtForwardFrom: string | null;
  /** True when this read rebuilt the graph because the graph's reader of the code changed. */
  readerChanged: boolean;
  /** True when this read rebuilt a type-based graph because the checker or the installed packages changed. */
  toolChanged: boolean;
  resolution: { strategy: ResolutionStrategy; note: string | null };
  statementsNotRead: number;
};

export type GraphView = { db: Database; layer: string; freshness: Freshness; repo: { name: string | null; dir: string } };

const toolChangedSince = (row: LayerRow, repoDir: string): boolean => row.strategy === TYPE_BASED && !stillBuiltWith(repoDir, row.built_with);

/** Brings the base layer to `commit` unless it is there already. */
async function bringForward(
  db: Database,
  repoDir: string,
  commit: string,
  strategy: ResolutionStrategy,
): Promise<{ from: string | null; readerChanged: boolean; toolChanged: boolean; stats: BuildStats | null }> {
  const held = layerRow(db, BASE_LAYER);
  const sameReader = held !== null && held.extractor === EXTRACTOR_VERSION && held.strategy === strategy;
  const toolChanged = sameReader && toolChangedSince(held, repoDir);
  if (sameReader && held.commit_sha === commit && !toolChanged) return { from: null, readerChanged: false, toolChanged: false, stats: null };
  const stats = await buildLayer(db, repoDir, commit, BASE_LAYER, { strategy });
  if (held !== null && held.commit_sha === commit) return { from: null, readerChanged: !sameReader, toolChanged, stats };
  return { from: held?.commit_sha ?? "none", readerChanged: held !== null && held.extractor !== EXTRACTOR_VERSION, toolChanged, stats };
}

/** Opens a repo's graph for a read, brought forward to its base branch's newest commit first. The caller closes `view.db`. */
export async function openView(projectDir: string, store: Store, options: { repo?: string } = {}): Promise<GraphView> {
  const repo = repoOf(store, projectDir, options.repo);
  const baseBranch = baseBranchOf(repo);
  const commit = currentBaseCommit(repo.dir, baseBranch);
  const db = openGraphDb(projectDir, repo.name);
  try {
    const { from, readerChanged, toolChanged } = await bringForward(db, repo.dir, commit, repo.strategy);
    const freshness: Freshness = {
      baseBranch,
      commit,
      broughtForwardFrom: from,
      readerChanged,
      toolChanged,
      resolution: { strategy: repo.strategy, note: layerNoteText(layerRow(db, BASE_LAYER)?.strategy_note ?? null) },
      statementsNotRead: layerNotRead(db, BASE_LAYER).statements ?? 0,
    };
    return { db, layer: BASE_LAYER, repo: { name: repo.name, dir: repo.dir }, freshness };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Indexes a repo's base branch now; with `rebuild`, forgets every cached parse and rebuilds from scratch. */
export async function indexProject(
  projectDir: string,
  store: Store,
  options: { rebuild: boolean; repo?: string },
): Promise<BuildStats & { baseBranch: string; repo: string | null }> {
  const repo = repoOf(store, projectDir, options.repo);
  const baseBranch = baseBranchOf(repo);
  const commit = currentBaseCommit(repo.dir, baseBranch);
  const db = openGraphDb(projectDir, repo.name);
  try {
    if (options.rebuild) db.run("DELETE FROM parsed");
    const stats = await buildLayer(db, repo.dir, commit, BASE_LAYER, { force: true, strategy: repo.strategy });
    return { ...stats, baseBranch, repo: repo.name };
  } finally {
    db.close();
  }
}
