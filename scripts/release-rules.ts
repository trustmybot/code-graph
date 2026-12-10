// The release rules release.yml enforces (docs/RELEASE.md, "What a stable release must hold").
// Ported from trustmybot/tmb's scripts/release-rules.ts; code-graph publishes to npm and keeps its
// GitHub releases on its own repo, not on a separate releases repo.
//   bun scripts/release-rules.ts channel <tag>
//       prints `version=X.Y.Z[-rc.N]` and `channel=rc|stable` for $GITHUB_OUTPUT, and fails on a
//       tag that is neither vX.Y.Z nor vX.Y.Z-rc.N
//   bun scripts/release-rules.ts check-stable <tag> <sha>
//       a stable tag vX.Y.Z passes only when an rc tag vX.Y.Z-rc.N points at <sha> and its
//       prerelease exists in trustmybot/code-graph; an rc tag always passes
//   bun scripts/release-rules.ts notes <tag>
//       prints GitHub's generated release notes for trustmybot/code-graph since the newest earlier
//       tag of the same kind (stable or rc), or the one-line note when the API fails
//   bun scripts/release-rules.ts move-main <sha>
//       fast-forwards origin's main to <sha>, and fails when main is not an ancestor of it
// Every git and gh call goes through a runner, so the tests stub both.
import { spawnSync } from "node:child_process";

export const SOURCE_REPO = "trustmybot/code-graph";

export type RunResult = { status: number; stdout: string; stderr: string };
/** Runs a program (git or gh) with its arguments. */
export type Runner = (program: string, args: readonly string[]) => RunResult;

export const spawnRunner: Runner = (program, args) => {
  const result = spawnSync(program, [...args], { encoding: "utf8", timeout: 60_000 });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? String(result.error) : ""),
  };
};

/** The outcome of a rule: ok, with a message to print either way. */
export type Verdict = { ok: boolean; message: string };

export type ReleaseTag = { tag: string; core: [number, number, number]; rc: number | null };

// No leading zeros: npm refuses a version such as 01.2.0, so the tag is refused before the publish.
const NUMBER = "(0|[1-9]\\d*)";
const TAG_SHAPE = new RegExp(`^v${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-rc\\.${NUMBER})?$`);

/** A release tag vX.Y.Z or vX.Y.Z-rc.N, or null for any other name. */
export function parseTag(tag: string): ReleaseTag | null {
  const match = TAG_SHAPE.exec(tag.trim());
  if (!match) return null;
  return {
    tag: tag.trim(),
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    rc: match[4] === undefined ? null : Number(match[4]),
  };
}

export type Channel = "rc" | "stable";

/** The npm dist-tag each channel publishes under. */
export const DIST_TAG: Record<Channel | "dev", string> = { dev: "dev", rc: "rc", stable: "latest" };

/** A tag's version (the tag without its `v`) and channel, or the refusal for any other tag. */
export function tagChannel(tag: string): { ok: true; version: string; channel: Channel; distTag: string } | { ok: false; message: string } {
  const parsed = parseTag(tag);
  if (!parsed) return { ok: false, message: `tag ${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N` };
  const channel: Channel = parsed.rc === null ? "stable" : "rc";
  return { ok: true, version: parsed.tag.slice(1), channel, distTag: DIST_TAG[channel] };
}

/** Release order: negative when a is older. A stable release sorts after its rcs. */
export function compareTags(a: ReleaseTag, b: ReleaseTag): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i]! - b.core[i]!;
  if (a.rc === b.rc) return 0;
  if (a.rc === null) return 1;
  if (b.rc === null) return -1;
  return a.rc - b.rc;
}

/** The newest tag of the same kind (stable or rc) older than `tag`, or undefined when there is none. */
export function previousTag(tag: string, tags: readonly string[]): string | undefined {
  const current = parseTag(tag);
  if (!current) throw new Error(`${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N`);
  const isRc = current.rc !== null;
  let best: ReleaseTag | undefined;
  for (const name of tags) {
    const candidate = parseTag(name);
    if (!candidate || (candidate.rc !== null) !== isRc) continue;
    if (compareTags(candidate, current) >= 0) continue;
    if (!best || compareTags(candidate, best) > 0) best = candidate;
  }
  return best?.tag;
}

/** The note a release gets when the generate-notes API fails. */
export function fallbackNote(tag: string, sha: string): string {
  const parsed = parseTag(tag);
  const channel = parsed?.rc === null ? "stable" : "rc";
  return `code-graph ${tag.replace(/^v/, "")} (${channel}) from ${SOURCE_REPO}@${sha}.`;
}

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** The commit a tag points at, peeled through an annotated tag. */
function tagCommit(run: Runner, tag: string): string | undefined {
  const result = run("git", ["rev-list", "-n", "1", tag]);
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

/** Whether `tag` has a published prerelease on the repo: the rc run makes it only after its npm publish. */
function hasPrerelease(run: Runner, tag: string): boolean {
  const result = run("gh", ["release", "view", tag, "--repo", SOURCE_REPO, "--json", "isPrerelease", "-q", ".isPrerelease"]);
  return result.status === 0 && result.stdout.trim() === "true";
}

/** A stable tag may publish only on a commit an rc of the same version passed. */
export function checkStable(tag: string, sha: string, run: Runner): Verdict {
  const parsed = parseTag(tag);
  if (!parsed) return { ok: false, message: `${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N` };
  if (parsed.rc !== null) return { ok: true, message: `${tag} is an rc: no rc is needed before it` };
  if (!sha.trim()) return { ok: false, message: `no commit given for ${tag}` };

  const listed = run("git", ["tag", "--list", `${parsed.tag}-rc.*`]);
  if (listed.status !== 0) return { ok: false, message: `git tag --list failed: ${listed.stderr.trim()}` };
  const rcTags = lines(listed.stdout)
    .map(parseTag)
    .filter((t): t is ReleaseTag => t !== null && t.rc !== null && compareTags({ ...t, rc: null }, parsed) === 0)
    .sort((a, b) => compareTags(b, a));
  if (rcTags.length === 0) {
    return { ok: false, message: `${tag} is refused: no rc tag ${tag}-rc.N exists. Cut an rc on ${sha} and let it publish first.` };
  }

  const onCommit = rcTags.filter((t) => tagCommit(run, t.tag) === sha.trim());
  if (onCommit.length === 0) {
    const names = rcTags.map((t) => t.tag).join(", ");
    return {
      ok: false,
      message: `${tag} is refused: no rc tag of ${tag} points at ${sha} (${names} point at other commits). Tag ${tag} on the commit an rc passed.`,
    };
  }
  const published = onCommit.find((t) => hasPrerelease(run, t.tag));
  if (!published) {
    const names = onCommit.map((t) => t.tag).join(", ");
    return {
      ok: false,
      message: `${tag} is refused: ${names} points at ${sha} but has no published prerelease in ${SOURCE_REPO}.`,
    };
  }
  return { ok: true, message: `${tag} on ${sha} passed as ${published.tag}` };
}

/** GitHub's generated notes since the previous tag of the same kind, or the one-line note when the API fails. */
export function releaseNotes(tag: string, sha: string, run: Runner): { notes: string; generated: boolean; warning?: string } {
  const listed = run("git", ["tag", "--list", "v*"]);
  const previous = listed.status === 0 ? previousTag(tag, lines(listed.stdout)) : undefined;
  const args = ["api", `repos/${SOURCE_REPO}/releases/generate-notes`, "-f", `tag_name=${tag}`];
  if (previous) args.push("-f", `previous_tag_name=${previous}`);
  args.push("-q", ".body");
  const result = run("gh", args);
  const body = result.stdout.trim();
  if (result.status === 0 && body !== "") return { notes: body, generated: true };
  const reason = result.status === 0 ? "it returned no notes" : result.stderr.trim() || `exit ${result.status}`;
  return { notes: fallbackNote(tag, sha), generated: false, warning: `the generate-notes API failed (${reason}); using the one-line note` };
}

/** Fast-forwards origin's main to `sha`; refuses when main is not an ancestor of it. */
export function moveMain(sha: string, run: Runner): Verdict {
  const target = sha.trim();
  if (!target) return { ok: false, message: "no commit given to move main to" };
  const fetched = run("git", ["fetch", "origin", "main"]);
  if (fetched.status !== 0) return { ok: false, message: `could not fetch origin's main: ${fetched.stderr.trim()}` };
  const ancestor = run("git", ["merge-base", "--is-ancestor", "FETCH_HEAD", target]);
  if (ancestor.status === 1) return { ok: false, message: mainMovedMessage(target) };
  if (ancestor.status !== 0) return { ok: false, message: `git merge-base failed: ${ancestor.stderr.trim()}` };
  const pushed = run("git", ["push", "origin", `${target}:refs/heads/main`]);
  if (pushed.status !== 0) return { ok: false, message: pushFailureMessage(target, pushed.stderr) };
  return { ok: true, message: `main moved to ${target}` };
}

/** Also the message when main moves between the fetch and the push: the cause and the remedy are the same. */
function mainMovedMessage(target: string): string {
  return `main cannot fast-forward to ${target}: main has commits that ${target} does not. Nothing was pushed and the release stays published; settle main by hand.`;
}

// GitHub's refusal for a protected branch says GH006 or "protected branch"; git's for a moved branch says one of the others.
const PROTECTED_MAIN = /GH006|GH013|protected branch|repository rule violations/i;
const MOVED_MAIN = /\[rejected\]|non-fast-forward|fetch first/i;

function pushFailureMessage(target: string, stderr: string): string {
  if (PROTECTED_MAIN.test(stderr)) {
    return `main is protected: GitHub refused to move it to ${target}, since the workflow's token cannot push to a protected main. Nothing was pushed and the release stays published; settle main by hand.`;
  }
  if (MOVED_MAIN.test(stderr)) return mainMovedMessage(target);
  return `pushing ${target} to main failed: ${stderr.trim()}`;
}

const USAGE = "usage: release-rules.ts channel <tag> | check-stable <tag> <sha> | notes <tag> | move-main <sha>";

export function main(argv: readonly string[], run: Runner = spawnRunner, env: NodeJS.ProcessEnv = process.env): number {
  const [command, ...rest] = argv;
  if (command === "channel" && rest.length === 1) {
    const result = tagChannel(rest[0]!);
    if (!result.ok) {
      console.error(result.message);
      return 1;
    }
    console.log(`version=${result.version}\nchannel=${result.channel}\ndist_tag=${result.distTag}`);
    return 0;
  }
  if (command === "check-stable" && rest.length === 2) return report(checkStable(rest[0]!, rest[1]!, run));
  if (command === "move-main" && rest.length === 1) return report(moveMain(rest[0]!, run));
  if (command === "notes" && rest.length === 1) {
    const tag = rest[0]!;
    if (!parseTag(tag)) {
      console.error(`${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N`);
      return 1;
    }
    const sha = env.GITHUB_SHA?.trim() || tagCommit(run, tag) || "unknown";
    const result = releaseNotes(tag, sha, run);
    if (result.warning) console.error(result.warning);
    console.log(result.notes);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

function report(verdict: Verdict): number {
  if (verdict.ok) console.log(verdict.message);
  else console.error(verdict.message);
  return verdict.ok ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
