// Prints the dev version for HEAD of the current repo. By SemVer it sorts above every release in
// HEAD's history and below the next one:
//   X.Y.Z-rc.N.dev.<n>[.gh<PR>]  after the release candidate vX.Y.Z-rc.N, the highest in HEAD's history
//   X.Y.Z-dev.<n>[.gh<PR>]       before the first candidate of X.Y.Z
//   X.Y.Z  package.json version
//   n      first-parent commits since the highest stable vX.Y.Z tag in HEAD's history (all of them with
//          no such tag), or one more than the last build of the same X.Y.Z[-rc.N] when a stable tag
//          made since would count it lower
//   PR     number from the HEAD merge or squash commit subject, omitted when there is none
// Fails when HEAD's history holds a release that no build of package.json's version can sort above.
// The result is valid SemVer, so dev-release.yml uses it as is: the version of all seven packages,
// and the tag v<version> of the GitHub prerelease that holds their tarballs. A dev tag is neither
// vX.Y.Z nor vX.Y.Z-rc.N, so it never counts here as a release.
// Ported from trustmybot/tmb's scripts/dev-version.ts.
import { spawnSync } from "node:child_process";
import pkg from "../package.json" with { type: "json" };
import { compareTags, parseTag, type ReleaseTag } from "./release-rules.ts";

function highest(tags: readonly string[], counts: (tag: ReleaseTag) => boolean = () => true): ReleaseTag | undefined {
  return tags
    .map(parseTag)
    .filter((tag): tag is ReleaseTag => tag !== null && counts(tag))
    .sort(compareTags)
    .at(-1);
}

export function highestStableTag(tags: readonly string[]): string | undefined {
  return highest(tags, (tag) => tag.rc === null)?.tag;
}

export function prNumberFromSubject(subject: string): number | undefined {
  const match = /^Merge pull request #(\d+) from /.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
  return match ? Number(match[1]) : undefined;
}

/** What a dev version starts with, up to its count: `X.Y.Z-rc.N.dev.` after a candidate, else `X.Y.Z-dev.`. */
function devPrefix(base: string, rc?: number): string {
  return rc === undefined ? `${base}-dev.` : `${base}-rc.${rc}.dev.`;
}

export function formatDevVersion(base: string, commitCount: number, pr?: number, rc?: number): string {
  return `${devPrefix(base, rc)}${commitCount}${pr === undefined ? "" : `.gh${pr}`}`;
}

/**
 * The candidate of version `base` that a build comes after, by number; undefined before the first.
 * `tags` are those in the build's history. Throws when one is a release at or above `base` that no
 * build of `base` sorts above: its stable release, or any release of a higher version.
 */
function candidateBefore(base: string, tags: readonly string[]): number | undefined {
  const next = parseTag(`v${base}`);
  if (next?.rc !== null) throw new Error(`package.json's version must be X.Y.Z, got ${JSON.stringify(base)}`);
  const last = highest(tags);
  if (last === undefined) return undefined;
  if (compareTags(last, next) >= 0) throw new Error(`package.json is at ${base} but ${last.tag} is already released: move package.json to the next version`);
  return compareTags({ ...last, rc: null }, next) === 0 ? last.rc! : undefined;
}

function git(repo: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr?.trim() || result.error?.message}`);
  return result.stdout.trim();
}

/** The dev version for HEAD of the repo at `repo`, whose package.json is at `base`. */
export function devVersion(repo: string, base: string): string {
  const tags = git(repo, ["tag", "--merged", "HEAD"]).split("\n");
  const rc = candidateBefore(base, tags);
  const lastTag = highestStableTag(tags);
  const count = Number(git(repo, ["rev-list", "--first-parent", "--count", lastTag ? `${lastTag}..HEAD` : "HEAD"]));
  // A stable tag set on an earlier commit after builds of this version restarts the count. Builds of
  // HEAD itself are left out, so a second run names the same version and its release is refused.
  const start = `v${devPrefix(base, rc)}`;
  const built = git(repo, ["tag", "--merged", "HEAD", "--no-contains", "HEAD"])
    .split("\n")
    .filter((tag) => tag.startsWith(start))
    .map((tag) => Number.parseInt(tag.slice(start.length), 10) || 0);
  const pr = prNumberFromSubject(git(repo, ["log", "-1", "--format=%s", "HEAD"]));
  return formatDevVersion(base, Math.max(count, ...built.map((n) => n + 1)), pr, rc);
}

if (import.meta.main) {
  try {
    console.log(devVersion(process.cwd(), pkg.version));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
