// The words of an answer on the parity repos (cli-binary.ts) that differ on each run, set to
// placeholders, so an answer frozen from the deleted TypeScript (tests/lib/frozen.ts) compares on any
// run: each repo's path, the commits of its history, the times a graph was built and the ids (ULIDs)
// of its areas and concepts; and the version an MCP server names, which moves with each release.
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import type { Repos } from "./cli-binary.ts";

const REPO_NAMES = ["shop", "plain", "bare", "behind"] as const;

/** The MCP server's name and version as `initialize` answers them; the version is package.json's. */
export const SERVER_INFO = `"serverInfo":{"name":"code-graph","version":"${pkg.version}"}`;

/** Every commit of the repo's history, newest first; none in a repo with no commit. */
function commitsOf(repo: string): string[] {
  const done = Bun.spawnSync(["git", "rev-list", "--all"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  return done.exitCode === 0 ? done.stdout.toString().split("\n").filter((line) => line !== "") : [];
}

/** Returns `text` with each repo's path set to `<name>`, each commit, whole or cut to 7 or more characters, to `<commit>`, each ISO time to `<time>`, each ULID to `<id>` and the version in SERVER_INFO to `<version>`. */
export function neutral(text: string, repos: Repos): string {
  let out = text.replace(SERVER_INFO, SERVER_INFO.replace(pkg.version, "<version>"));
  // A repo's path, then the same path from the working folder, longest first so no path is cut by another.
  const paths = REPO_NAMES.flatMap((name) => [
    [repos[name], `<${name}>`],
    [path.relative(process.cwd(), repos[name]), `<${name}>`],
  ] as const).sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of paths) out = out.split(from).join(to);
  const commits = REPO_NAMES.flatMap((name) => commitsOf(repos[name]));
  out = out.replace(/\b[0-9a-f]{7,40}\b/g, (hex) => (commits.some((commit) => commit.startsWith(hex)) ? "<commit>" : hex));
  out = out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>");
  return out.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "<id>");
}
