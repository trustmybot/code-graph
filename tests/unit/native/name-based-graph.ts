// A repo's name-based graph, built through the package's exports (the Rust build), as the
// `code-graph index --strategy name-based` command builds it: the base layer at the given commit.
import { BASE_LAYER, buildLayer, graphDbPath, openGraphDb } from "../../../src/index.ts";

/** Builds `repo`'s name-based base layer at `commit` and returns its graph.db file. */
export async function indexNameBased(repo: string, commit: string): Promise<string> {
  const db = openGraphDb(repo);
  try {
    await buildLayer(db, repo, commit, BASE_LAYER, { force: true, strategy: "name-based" });
  } finally {
    db.close();
  }
  return graphDbPath(repo);
}
