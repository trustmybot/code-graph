// The release rules release.yml enforces (docs/RELEASE.md, "What a stable release must hold").
// Ported from trustmybot/tmb's scripts/release-rules.ts; code-graph ships its builds as assets of
// GitHub releases on its own repo, not on a separate releases repo, and publishes nothing to npm.
// A dev prerelease's tag, vX.Y.Z-dev.<n>[.gh<PR>] or vX.Y.Z-rc.N.dev.<n>[.gh<PR>], is neither shape below, so every rule ignores it.
//   bun scripts/release-rules.ts channel <tag>
//       prints `version=X.Y.Z[-rc.N]` and `channel=rc|stable` for $GITHUB_OUTPUT, and fails on a
//       tag that is neither vX.Y.Z nor vX.Y.Z-rc.N
//   bun scripts/release-rules.ts check-stable <tag> <sha>
//       a stable tag vX.Y.Z passes only when an rc tag vX.Y.Z-rc.N points at <sha> and its
//       prerelease exists in trustmybot/code-graph; an rc tag always passes
//   bun scripts/release-rules.ts inherit <tag> <sha>
//       prints for $GITHUB_OUTPUT what the tag inherits: `packages-run=<id>`, the run whose packages
//       it publishes, empty when they are to be built, and `bypass=<who and why>`, empty when the
//       checks were not bypassed. An rc tag is refused without a passed run by hand on <sha>, unless
//       the tag's message bypasses it; the summary then says so too. A bypass counts only in the tag
//       object this push delivered, $PUSHED_OBJECT, and when both $GITHUB_ACTOR, who pushed it, and
//       $TRIGGERING_ACTOR, who started this attempt, are admins. A stable tag is refused without a
//       passed run by hand or an rc's own run that published on <sha>
//   bun scripts/release-rules.ts inherit <tag> <sha> <packages-run> <bypass>
//       asks the same again before publishing, and also refuses the tag when the answer is no longer
//       the one given, which the release was made from; that run's packages may have expired since
//   bun scripts/release-rules.ts notes <tag>
//       prints GitHub's generated release notes for trustmybot/code-graph since the newest earlier
//       tag of the same kind (stable or rc), or the one-line note when the API fails, below $BYPASS
//   bun scripts/release-rules.ts move-main <sha>
//       fast-forwards origin's main to <sha>, and fails when main is not an ancestor of it
// Every git and gh call goes through a runner, so the tests stub both.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { PLATFORM_TARGETS } from "../src/native/platform.ts";

export const SOURCE_REPO = "trustmybot/code-graph";

export type RunResult = { status: number; stdout: string; stderr: string };
/** Runs a program (git or gh) with its arguments. */
export type Runner = (program: string, args: readonly string[]) => RunResult;

export const spawnRunner: Runner = (program, args) => {
  const result = spawnSync(program, [...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? (result.error ? String(result.error) : ""),
  };
};

/** The outcome of a rule: ok, with a message to print either way. */
export type Verdict = { ok: boolean; message: string };

export type ReleaseTag = { tag: string; core: [number, number, number]; rc: number | null };

// No leading zeros: SemVer and npm refuse a version such as 01.2.0, so the tag is refused before the build.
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

/** A tag's version (the tag without its `v`) and channel, or the refusal for any other tag. */
export function tagChannel(tag: string): { ok: true; version: string; channel: Channel } | { ok: false; message: string } {
  const parsed = parseTag(tag);
  if (!parsed) return { ok: false, message: `tag ${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N` };
  const channel: Channel = parsed.rc === null ? "stable" : "rc";
  return { ok: true, version: parsed.tag.slice(1), channel };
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

/** Whether `tag` has a published prerelease on the repo. One can be made by hand, so it proves no checks: `inheritChecks` does. */
function hasPrerelease(run: Runner, tag: string): boolean {
  const result = run("gh", ["release", "view", tag, "--repo", SOURCE_REPO, "--json", "isPrerelease", "-q", ".isPrerelease"]);
  return result.status === 0 && result.stdout.trim() === "true";
}

/** The rc tags of a stable tag's version, newest first; throws when git cannot list them. */
function rcTagsOf(run: Runner, stable: ReleaseTag): ReleaseTag[] {
  const listed = run("git", ["tag", "--list", `${stable.tag}-rc.*`]);
  if (listed.status !== 0) throw new Error(`git tag --list failed: ${listed.stderr.trim()}`);
  return lines(listed.stdout)
    .map(parseTag)
    .filter((t): t is ReleaseTag => t !== null && isRcOf(t, stable))
    .sort((a, b) => compareTags(b, a));
}

const isRcOf = (tag: ReleaseTag, stable: ReleaseTag): boolean => tag.rc !== null && compareTags({ ...tag, rc: null }, stable) === 0;

/** A stable tag may publish only on the commit of a published rc of the same version. */
export function checkStable(tag: string, sha: string, run: Runner): Verdict {
  const parsed = parseTag(tag);
  if (!parsed) return { ok: false, message: `${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N` };
  if (parsed.rc !== null) return { ok: true, message: `${tag} is an rc: no rc is needed before it` };
  if (!sha.trim()) return { ok: false, message: `no commit given for ${tag}` };

  let rcTags: ReleaseTag[];
  try {
    rcTags = rcTagsOf(run, parsed);
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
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

const PACKAGE_NAMES: readonly string[] = PLATFORM_TARGETS.map((t) => t.target);

/** The jobs of release.yml that must have succeeded, by the names GitHub lists: a called workflow's job is `<caller> / <job>`. */
export const RELEASE_CHECKS: readonly string[] = [
  "version",
  "test",
  "native / ubuntu-latest",
  "install-windows",
  "windows / windows-latest",
  ...PACKAGE_NAMES.map((name) => `build / ${name}`),
];

/** The jobs of release.yml a passed run by hand may have without a success (docs/RELEASE.md, section 4). */
export const MAY_LACK_SUCCESS: readonly string[] = ["native-macos", "publish", "move-main"];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** GitHub's answer to a read of its API; throws when it fails or is not JSON. */
function readApi(run: Runner, path: string, flags: readonly string[] = []): unknown {
  const result = run("gh", ["api", ...flags, `repos/${SOURCE_REPO}/${path}`]);
  if (result.status !== 0) throw new Error(`GitHub did not answer ${path}: ${result.stderr.trim() || `exit ${result.status}`}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw unreadable(path);
  }
}

const unreadable = (path: string): Error => new Error(`GitHub's answer to ${path} cannot be read`);

function readObject(run: Runner, path: string): Json {
  const answer = readApi(run, path);
  if (!isObject(answer)) throw unreadable(path);
  return answer;
}

/** The entries under `key` on every page of a list; throws when they are fewer than GitHub counts. */
function readList(run: Runner, path: string, key: string): Json[] {
  const pages = readApi(run, path, ["--paginate", "--slurp"]);
  if (!Array.isArray(pages) || pages.length === 0) throw unreadable(path);
  const entries = pages.flatMap((page: unknown) => {
    const list = isObject(page) ? page[key] : undefined;
    if (!Array.isArray(list) || !list.every(isObject)) throw unreadable(path);
    return list;
  });
  const total = (pages[0] as Json).total_count;
  if (typeof total !== "number" || entries.length < total) throw unreadable(path);
  return entries;
}

type Job = { name: string; state: string; succeeded: boolean };

/** The jobs of a run's latest attempt, or of all its attempts. */
function jobsOf(run: Runner, id: number, attempts: "latest" | "all"): Job[] {
  return readList(run, `actions/runs/${id}/jobs?filter=${attempts}&per_page=100`, "jobs").map((job) => ({
    name: String(job.name),
    state: String(job.conclusion ?? job.status),
    succeeded: job.status === "completed" && job.conclusion === "success",
  }));
}

/** Why a run by hand did not pass, one entry for each job at fault; empty when it passed. */
function faultsOf(run: Runner, id: number): string[] {
  const jobs = jobsOf(run, id, "latest").map((job) => ({ ...job, topLevel: job.name.split(" / ")[0]! }));
  const missing = [
    ...RELEASE_CHECKS.filter((name) => !jobs.some((job) => job.name === name)),
    ...MAY_LACK_SUCCESS.filter((name) => !jobs.some((job) => job.topLevel === name)),
  ];
  const unsuccessful = jobs.filter((job) => !job.succeeded && !MAY_LACK_SUCCESS.includes(job.topLevel));
  return [...unsuccessful.map((job) => `${job.name}: ${job.state}`), ...missing.map((name) => `${name}: missing`)];
}

/** The runs of release.yml that `event` started on `sha`, newest first; `ref` is the branch or the tag each ran on. */
function runsOn(run: Runner, sha: string, event: "workflow_dispatch" | "push"): { id: number; ref: string }[] {
  const path = `actions/workflows/release.yml/runs?event=${event}&head_sha=${sha}&per_page=100`;
  return readList(run, path, "workflow_runs")
    .filter((entry) => entry.event === event && entry.head_sha === sha)
    .map((entry) => {
      if (typeof entry.id !== "number") throw unreadable(path);
      return { id: entry.id, ref: String(entry.head_branch) };
    })
    .sort((a, b) => b.id - a.id);
}

/** The newest run by hand of release.yml that passed on `sha`, and why each newer one did not. */
function newestPassedRun(run: Runner, sha: string): { id: number | null; faults: string[] } {
  const faults: string[] = [];
  for (const { id } of runsOn(run, sha, "workflow_dispatch")) {
    const found = faultsOf(run, id);
    if (found.length === 0) return { id, faults };
    faults.push(`run ${id} did not pass (${found.join(", ")})`);
  }
  return { id: null, faults };
}

/**
 * The rc of `stable`'s version whose own run published on `sha`, or undefined when none did. Every
 * attempt counts: re-running a run that published fails, since its release is already there.
 */
function publishedRc(run: Runner, stable: ReleaseTag, sha: string): string | undefined {
  return runsOn(run, sha, "push").find(({ id, ref }) => {
    const tag = parseTag(ref);
    return tag !== null && isRcOf(tag, stable) && jobsOf(run, id, "all").some((job) => job.name === "publish" && job.succeeded);
  })?.ref;
}

/** Whether a run still holds all six platform packages. */
function hasPackages(run: Runner, id: number): boolean {
  const kept = readList(run, `actions/runs/${id}/artifacts?per_page=100`, "artifacts").filter((artifact) => artifact.expired === false);
  return PACKAGE_NAMES.every((name) => kept.some((artifact) => artifact.name === name));
}

/** The push that started the run: the object it gave the tag, who pushed it, and who started this attempt of the run. */
export type TagPush = { object: string; actor: string; triggeringActor: string };

/**
 * The object GitHub holds for a tag now, and its message, empty for a lightweight tag, whose object is
 * the commit; throws when the tag is not on `sha`.
 * Read from GitHub, because actions/checkout leaves the commit in place of an annotated tag object.
 */
function readTag(run: Runner, tag: string, sha: string): { object: string; message: string } {
  const refPath = `git/ref/tags/${tag}`;
  const target = readObject(run, refPath).object;
  if (!isObject(target) || typeof target.sha !== "string") throw unreadable(refPath);
  const annotated = target.type === "tag" ? readObject(run, `git/tags/${target.sha}`) : undefined;
  const commit = annotated ? annotated.object : target;
  if (!isObject(commit) || commit.sha !== sha) throw new Error(`${tag} no longer points at ${sha}`);
  if (!annotated) return { object: target.sha, message: "" };
  if (typeof annotated.message !== "string") throw unreadable(refPath);
  return { object: target.sha, message: annotated.message };
}

/**
 * Who bypasses the checks and why, or null when the tag's message asks for no bypass; throws when it may not.
 * A re-run keeps the pusher's name while the tag may have been replaced since, so the bypass must be in the
 * very object that was pushed.
 */
function bypassOf(run: Runner, tag: { object: string; message: string }, push: TagPush): string | null {
  const reason = /^Bypass-checks:(.*)$/m.exec(tag.message)?.[1]?.trim();
  if (reason === undefined) return null;
  if (reason === "") throw new Error("its message has a Bypass-checks line without a reason");
  const pushed = push.object.trim();
  if (pushed !== tag.object) {
    const fault = pushed ? "the tag was replaced after the push that started this run" : "nothing says which tag object was pushed";
    throw new Error(`${fault}, so its bypass does not count. Push the tag again under a new rc number, or delete it and push it again`);
  }
  const actor = push.actor.trim();
  const triggeringActor = push.triggeringActor.trim();
  if (!actor) throw new Error("nothing says which account pushed it, so the checks cannot be bypassed");
  if (!triggeringActor) throw new Error("nothing says which account started this attempt, so the checks cannot be bypassed");
  for (const account of new Set([actor, triggeringActor])) {
    const { permission } = readObject(run, `collaborators/${encodeURIComponent(account)}/permission`);
    if (permission !== "admin") throw new Error(`only an admin of ${SOURCE_REPO} may bypass the checks, and ${account} is none`);
  }
  return `Release checks bypassed by ${actor}: ${reason}`;
}

/**
 * What a tag's release takes from an earlier run: `passedRun` is the run by hand that passed, null when
 * the tag needed none; `packagesRun` is that run while it holds its packages, null when they are to be built.
 */
export type Inheritance = { ok: true; message: string; passedRun: number | null; packagesRun: number | null; bypass: string | null } | { ok: false; message: string };

/**
 * An rc tag needs a run by hand that passed on its commit, or an admin's bypass. A stable tag needs
 * such a run, or an rc's own run that published there. Whatever cannot be read from GitHub refuses the tag.
 */
export function inheritChecks(tag: string, commit: string, push: TagPush, run: Runner): Inheritance {
  const parsed = parseTag(tag);
  if (!parsed) return { ok: false, message: `${tag} is neither vX.Y.Z nor vX.Y.Z-rc.N` };
  const sha = commit.trim();
  if (!sha) return { ok: false, message: `no commit given for ${tag}` };
  const isRc = parsed.rc !== null;
  try {
    const bypass = isRc ? bypassOf(run, readTag(run, parsed.tag, sha), push) : null;
    if (bypass) return { ok: true, message: bypass, passedRun: null, packagesRun: null, bypass };
    const passed = newestPassedRun(run, sha);
    if (passed.id === null) {
      const found = passed.faults.join("; ") || "there is none";
      if (!isRc) {
        const rc = publishedRc(run, parsed, sha);
        if (rc) return { ok: true, message: `${rc} was released from ${sha}, and no run by hand passed there: the packages are built again`, passedRun: null, packagesRun: null, bypass: null };
        const rcTags = rcTagsOf(run, parsed).filter((t) => tagCommit(run, t.tag) === sha);
        const names = rcTags.map((t) => t.tag).join(", ") || "none";
        return {
          ok: false,
          message: `${tag} is refused: no rc's own run published from ${sha} (rc tags of ${tag} on it: ${names}), and no run by hand of the release checks passed on it: ${found}. Tag ${tag} on the commit an rc was released from, or run the checks with \`gh workflow run release.yml --ref ${tag}\`, and once they pass, re-run this run.`,
        };
      }
      return {
        ok: false,
        message: `${tag} is refused: no run by hand of the release checks passed on ${sha}: ${found}. Run them with \`gh workflow run release.yml --ref ${tag}\`, and once they pass, re-run this run.`,
      };
    }
    if (hasPackages(run, passed.id)) return { ok: true, message: `the checks passed on ${sha} in run ${passed.id}, whose packages are released`, passedRun: passed.id, packagesRun: passed.id, bypass: null };
    return { ok: true, message: `the checks passed on ${sha} in run ${passed.id}, whose packages are gone: they are built again`, passedRun: passed.id, packagesRun: null, bypass: null };
  } catch (error) {
    return { ok: false, message: `${tag} is refused: ${(error as Error).message}` };
  }
}

/** An earlier answer of `inherit`, as its outputs: empty for no run to take packages from and for no bypass. */
export type ActedOn = { packagesRun: string; bypass: string };

/** `now`, refused when a release made from the earlier answer `before` is not the one it allows. */
export function sameInheritance(tag: string, now: Inheritance, before: ActedOn): Inheritance {
  if (!now.ok) return now;
  const refuse = (change: string): Inheritance => ({ ok: false, message: `${tag} is refused: ${change} since this run's version job. Re-run all jobs of this run, not the failed ones alone.` });
  const bypass = now.bypass ?? "";
  if (bypass !== before.bypass) return refuse(`its bypass changed from "${before.bypass}" to "${bypass}"`);
  const packagesRun = String(now.packagesRun ?? "");
  if (packagesRun === before.packagesRun) return now;
  const expiredSince = packagesRun === "" && String(now.passedRun ?? "") === before.packagesRun;
  if (expiredSince) return { ...now, message: `the checks passed in run ${before.packagesRun}, whose packages were downloaded before they expired` };
  return refuse(`the run whose packages it releases changed from ${before.packagesRun || "none"} to ${packagesRun || "none"}`);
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

const USAGE = "usage: release-rules.ts channel <tag> | check-stable <tag> <sha> | inherit <tag> <sha> [<packages-run> <bypass>] | notes <tag> | move-main <sha>";

export function main(argv: readonly string[], run: Runner = spawnRunner, env: NodeJS.ProcessEnv = process.env): number {
  const [command, ...rest] = argv;
  if (command === "channel" && rest.length === 1) {
    const result = tagChannel(rest[0]!);
    if (!result.ok) {
      console.error(result.message);
      return 1;
    }
    console.log(`version=${result.version}\nchannel=${result.channel}`);
    return 0;
  }
  if (command === "check-stable" && rest.length === 2) return report(checkStable(rest[0]!, rest[1]!, run));
  if (command === "inherit" && (rest.length === 2 || rest.length === 4)) {
    const before = rest.length === 4 ? { packagesRun: rest[2]!, bypass: rest[3]! } : undefined;
    const answer = inheritChecks(rest[0]!, rest[1]!, { object: env.PUSHED_OBJECT ?? "", actor: env.GITHUB_ACTOR ?? "", triggeringActor: env.TRIGGERING_ACTOR ?? "" }, run);
    const result = before ? sameInheritance(rest[0]!, answer, before) : answer;
    console.error(result.message);
    if (!result.ok) return 1;
    if (result.bypass && !before && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `**${result.bypass}**\n`);
    console.log(`packages-run=${result.packagesRun ?? ""}\nbypass=${result.bypass ?? ""}`);
    return 0;
  }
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
    console.log(env.BYPASS ? `**${env.BYPASS}**\n\n${result.notes}` : result.notes);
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
