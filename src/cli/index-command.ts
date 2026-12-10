// `code-graph index`: builds the repo's base layer from a git commit, never from the working tree:
// --ref when given, else HEAD. A graph already built from that commit by this reader is kept.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BASE_LAYER,
  buildLayer,
  DEFAULT_RESOLUTION_STRATEGY,
  EXTRACTOR_VERSION,
  graphDbPath,
  hasNoCommit,
  languageCounts,
  type LayerRow,
  layerRow,
  openGraphDb,
  RESOLUTION_STRATEGIES,
  type ResolutionStrategy,
  stillBuiltWith,
  TYPE_BASED,
} from "../index.ts";
import { commitOf, indexCommandText, languageCountsLine, repoTop } from "../read/index.ts";
import { indexedLine } from "./format.ts";
import { COMMON_USAGE, type Io, parseCommand, PROGRAM, UsageError, writeJson } from "./io.ts";

export const INDEX_USAGE = `Usage: ${PROGRAM} index [--ref <ref>] [--strategy type-based|name-based] [--force]
  Build the repo's code graph from a git commit: --ref when given, else HEAD; never the working tree.
  Builds nothing when the graph is already current with that commit, unless --force.
  --ref <ref>        the commit to build from (a branch, tag or commit)
  --strategy <name>  how calls are resolved: type-based (the default) or name-based
  --force            build it again even when it is current
${COMMON_USAGE}`;

/** Whether the layer was built from `commit` by this reader and strategy, with the tools it would be built with now. */
function isCurrent(held: LayerRow | null, repo: string, commit: string, strategy: ResolutionStrategy): held is LayerRow {
  if (held === null || held.commit_sha !== commit || held.extractor !== EXTRACTOR_VERSION || held.strategy !== strategy) return false;
  return held.strategy !== TYPE_BASED || stillBuiltWith(repo, held.built_with);
}

function strategyOf(value: string | undefined): ResolutionStrategy {
  if (value === undefined) return DEFAULT_RESOLUTION_STRATEGY;
  if (!(RESOLUTION_STRATEGIES as readonly string[]).includes(value)) throw new UsageError(`--strategy must be ${RESOLUTION_STRATEGIES.join(" or ")}, got ${value}`);
  return value as ResolutionStrategy;
}

export async function indexCommand(args: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand(args, { ref: { type: "string" }, strategy: { type: "string" }, force: { type: "boolean" } });
  if (values.help) {
    io.out(INDEX_USAGE);
    return 0;
  }
  if (positionals.length > 0) throw new UsageError(`index takes no arguments, got ${positionals.join(" ")}`);
  const strategy = strategyOf(values.strategy);
  const repo = repoTop(io.cwd, values.repo);
  const ref = values.ref ?? "HEAD";
  if (values.ref === undefined && hasNoCommit(repo)) {
    // The graph is built from a commit, and there is none yet.
    if (values.json) writeJson(io, { repo, skipped: "no commit yet" });
    else io.out(`Skipped ${repo}: no commit yet; the first ${indexCommandText(repo, ref, { nameRepo: values.repo !== undefined })} after its first commit builds its code graph.`);
    return 0;
  }
  const commit = commitOf(repo, ref);
  const dataDir = path.dirname(graphDbPath(repo));
  const db = openGraphDb(repo);
  // The folder ignores itself, so `git add .` never stages the graph and the repo's own .gitignore is left alone;
  // a folder an earlier index made without one gets it now, and one that exists is the user's to keep.
  const ignoreFile = path.join(dataDir, ".gitignore");
  if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, "*\n");
  try {
    const held = layerRow(db, BASE_LAYER);
    if (values.force !== true && isCurrent(held, repo, commit, strategy)) {
      if (values.json) writeJson(io, { repo, ref, commit, current: true, strategy });
      else io.out(`The code graph of ${repo} is current: built from ${ref} at ${commit.slice(0, 12)} by this ${PROGRAM}; nothing to build (--force builds it again).`);
      return 0;
    }
    const stats = await buildLayer(db, repo, commit, BASE_LAYER, { force: true, strategy });
    const languages = languageCounts(db, BASE_LAYER);
    if (values.json) {
      writeJson(io, { repo, ref, current: false, ...stats, languages });
      return 0;
    }
    io.out(indexedLine(ref, stats));
    // Every part of the layer's note, of either kind, as written.
    if (stats.strategyNote !== null) io.out(`Note: ${stats.strategyNote}`);
    const line = languageCountsLine(languages);
    if (line !== "") io.out(line);
    return 0;
  } finally {
    db.close();
  }
}
