// The code graph's benchmark (trustmybot/tmb#244): each repo of the set, measured against its
// language's own tool, with the four scores of CODE_GRAPH.md's Benchmark section per strategy, per
// language and per repo.
//
//   bun tests/benchmark/run.ts           measure, print the scores, and say which stored ones fell or rose
//   bun tests/benchmark/run.ts --check   the same, and fail when an enforced stored score fell (the heavy test)
//   bun tests/benchmark/run.ts --write   measure and store the scores in scores.json, refused when one fell
//   bun tests/benchmark/run.ts --language <name> [--check | --write]
//                                        the same for one language's repos only: its stored entries
//                                        are compared and replaced, every other entry is kept as stored
//   bun tests/benchmark/run.ts --write --accept-fall <issue>
//                                        the same, but a fall in edge recall is stored with the issue
//                                        that caused it, refused unless edge precision is 100% for that
//                                        repo and resolution; `--check` then passes on the recorded score
//
// Each language's ground truth has a version, stored with the scores. A change to the ground truth raises
// it; the run against the new ground truth is then that language's new baseline when no enforced score
// misses more than before. With the same version, a lower share is a fall.
//
// scores.json is written by `--write` alone, never by hand. A pull request that raises a stored
// score shows the run's output. Every repo is at a fixed commit, tmb's included: each at its pin, fetched with `bun tests/lib/pinned-repo.ts <name>`.
// A pin moves only in a pull request that runs `--write`, which still refuses when a score fell.
// Edge recall is the score of record; resolved call sites is
// shown and stored beside it, and never fails the run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveCommit } from "../../src/git-source.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { compileDatabase, measureC, GROUND_TRUTH_VERSION as C_GROUND_TRUTH_VERSION } from "./c.ts";
import { measureGo, GROUND_TRUTH_VERSION as GO_GROUND_TRUTH_VERSION } from "./go.ts";
import { measureJava, GROUND_TRUTH_VERSION as JAVA_GROUND_TRUTH_VERSION } from "./java.ts";
import { measurePython, GROUND_TRUTH_VERSION as PY_GROUND_TRUTH_VERSION } from "./python.ts";
import { readRuntime } from "./python_runtime.ts";
import { measureRust, GROUND_TRUTH_VERSION as RUST_GROUND_TRUTH_VERSION } from "./rust.ts";
import { BENCH_REPOS, locate } from "./repos.ts";
import { acceptFallIssue, acceptFalls, carryAccepted, type Entry, entry, falls, format, isNotScored, type Language, rises, SCORE_NAMES, scoreOf, type ScoreName, type Stored, type Strategy, STRATEGIES } from "./score.ts";
import { measureTypescript, GROUND_TRUTH as TS_GROUND_TRUTH, GROUND_TRUTH_VERSION as TS_GROUND_TRUTH_VERSION } from "./typescript.ts";

export const SCORES_FILE = path.join(import.meta.dir, "scores.json");
const COMMAND = "bun tests/benchmark/run.ts --write";

const TITLES: Record<ScoreName, string> = {
  fileRecall: "File recall",
  typeRecall: "Type recall",
  functionRecall: "Function recall",
  edgePrecision: "Edge precision",
  resolvedCallSites: "Resolved call sites (shown, not enforced)",
  edgeRecall: "Edge recall, against the ground truth",
  runtimeEdgeRecall: "Runtime edge recall, against the calls the repo's tests make (shown, not enforced)",
  runtimeSymbolRecall: "Runtime recall of relations between named symbols (shown, not enforced)",
  runtimeFilePairRecall: "Runtime recall of relations between files (shown, not enforced)",
  classifiedCallSites: "Classified call sites",
};

/** What each strategy needs installed, by language, for the reader of the scores. */
const INSTALLED: Record<string, Record<Strategy, string>> = {
  typescript: {
    nameBased: "nothing: code-graph's own parser",
    typeBased: "the compiler at code-graph's pin in code-graph's tools folder (`code-graph tools install typescript`); the repo's packages installed, for its calls of them to be outside",
  },
  python: {
    nameBased: "nothing: code-graph's own parser",
    typeBased: "pyright at code-graph's pin in code-graph's tools folder (`code-graph tools install python`); the repo's own virtual environment, for its calls of packages to be outside",
  },
  go: { nameBased: "nothing: code-graph's own parser", typeBased: "the user's own `go`, which runs the helper code-graph carries; the repo's modules in the module cache, for its calls of them to be known (measured with none)" },
  java: { nameBased: "nothing: code-graph's own parser", typeBased: "a JDK, whose `java` runs the adapter code-graph carries; no class path, so the repo's calls of its libraries are unresolved" },
  rust: { nameBased: "nothing: code-graph's own parser", typeBased: "the user's own rust-analyzer; the repo's crates in Cargo's home, for its calls of them to be outside" },
  c: { nameBased: "nothing: code-graph's own parser", typeBased: "the user's own `clangd`, and the project's compile database in the repo (build/compile_commands.json), made by CMake" },
  cpp: { nameBased: "nothing: code-graph's own parser", typeBased: "the user's own `clangd`, and the project's compile database in the repo (build/compile_commands.json), made by CMake" },
};

type Seconds = { graph: number; groundTruth: number };
type Run = { stored: Stored; seconds: Record<string, Partial<Record<Strategy, Seconds>>>; detail: Record<string, string[]> };

/** Measures every repo of the set, or only those of `language`; throws, naming each, when one cannot be measured. */
async function measureAll(language: Language | null): Promise<Run> {
  const errors: string[] = [];
  const entries: Entry[] = [];
  const seconds: Run["seconds"] = {};
  const detail: Run["detail"] = {};
  for (const r of BENCH_REPOS.filter((repo) => language === null || repo.language === language)) {
    const where = locate(r);
    if ("error" in where) {
      errors.push(`${r.repo}: ${where.error}`);
      continue;
    }
    const sha = resolveCommit(where.folder, where.ref);
    if (sha === null) {
      errors.push(`${r.repo}: ${where.folder} has no commit ${where.ref}`);
      continue;
    }
    // C and C++ are measured against the compiler, which reads the repo by its compile database.
    const database = r.language === "c" || r.language === "cpp" ? compileDatabase(where.folder, r.fetched?.env ?? "") : null;
    if (database !== null && "error" in database) {
      errors.push(`${r.repo}: ${database.error}`);
      continue;
    }
    // Python is also measured against the calls seen while the repo's own tests run, collected before the run.
    const runtime = r.language === "python" ? readRuntime(r.repo, sha) : null;
    if (runtime !== null && "error" in runtime) {
      errors.push(`${r.repo}: ${runtime.error}`);
      continue;
    }
    console.error(`measuring ${r.repo} (${r.language}) at ${sha.slice(0, 7)}…`);
    const secs = (ms: { graph: number; groundTruth: number }): Seconds => ({ graph: ms.graph / 1000, groundTruth: ms.groundTruth / 1000 });
    const measure = async (strategy: Strategy) =>
      r.language === "typescript"
        ? { ...(await measureTypescript(where.folder, sha, strategy)), groundTruth: TS_GROUND_TRUTH }
        : r.language === "python"
          ? await measurePython(where.folder, sha, strategy, runtime!)
          : r.language === "go"
            ? await measureGo(where.folder, sha, strategy)
            : r.language === "java"
              ? await measureJava(where.folder, sha, strategy)
              : r.language === "rust"
                ? await measureRust(where.folder, sha, strategy)
                : await measureC(where.folder, sha, database!.file, strategy);
    const a = await measure("nameBased");
    const b = await measure("typeBased");
    entries.push(entry({ repo: r.repo, language: r.language, commit: sha, groundTruth: a.groundTruth }, { nameBased: a.scores, typeBased: b.scores }));
    seconds[r.repo] = { nameBased: secs(a.ms), typeBased: secs(b.ms) };
    detail[r.repo] = [...a.detail.map((d) => `name-based resolution, ${d}`), ...b.detail.map((d) => `type-based resolution, ${d}`)];
  }
  if (errors.length > 0) throw new Error(`the benchmark cannot measure:\n${errors.join("\n")}`);
  const versions: Record<Language, number> = { typescript: TS_GROUND_TRUTH_VERSION, python: PY_GROUND_TRUTH_VERSION, go: GO_GROUND_TRUTH_VERSION, java: JAVA_GROUND_TRUTH_VERSION, rust: RUST_GROUND_TRUTH_VERSION, c: C_GROUND_TRUTH_VERSION, cpp: C_GROUND_TRUTH_VERSION };
  const groundTruthVersions = language === null ? versions : { [language]: versions[language] };
  return { stored: { command: COMMAND, groundTruthVersions, entries }, seconds, detail };
}

/** The languages of the set, for `--language`. */
const LANGUAGES: readonly Language[] = [...new Set(BENCH_REPOS.map((r) => r.language))];

/** The language after `--language`, null when the flag is absent, or an error. */
export function languageArg(args: string[]): Language | null | { error: string } {
  const at = args.indexOf("--language");
  if (at < 0) return null;
  const name = args[at + 1];
  const found = LANGUAGES.find((l) => l === name);
  return found ?? { error: `--language needs one of ${LANGUAGES.join(", ")}, got ${name === undefined ? "nothing" : `'${name}'`}` };
}

/** The stored scores of one language alone, to compare a run of that language with; all of them when `language` is null. */
function storedOf(stored: Stored, language: Language | null): Stored {
  if (language === null) return stored;
  const version = stored.groundTruthVersions?.[language];
  return { ...stored, groundTruthVersions: version === undefined ? {} : { [language]: version }, entries: stored.entries.filter((e) => e.language === language) };
}

/** The stored file with one language's entries and ground truth version replaced by a run of that language; the run itself when `language` is null. */
function mergedInto(stored: Stored | null, run: Stored, language: Language | null): Stored {
  if (language === null || stored === null) return run;
  const others = stored.entries.filter((e) => e.language !== language);
  const order = new Map(BENCH_REPOS.map((r, i) => [`${r.repo} ${r.language}`, i]));
  const entries = [...others, ...run.entries].sort((a, b) => (order.get(`${a.repo} ${a.language}`) ?? 0) - (order.get(`${b.repo} ${b.language}`) ?? 0));
  return { command: COMMAND, groundTruthVersions: { ...stored.groundTruthVersions, ...run.groundTruthVersions }, entries };
}

/** The scores as Markdown tables, for the terminal and for a pull request. */
export function report(run: Run): string {
  const out: string[] = [];
  out.push(`| Repo | Language | Commit | Strategy | ${SCORE_NAMES.map((n) => TITLES[n]).join(" | ")} |`);
  out.push(`|---|---|---|---|${SCORE_NAMES.map(() => "---").join("|")}|`);
  for (const e of run.stored.entries) {
    for (const strategy of STRATEGIES) out.push(`| ${e.repo} | ${e.language} | ${e.commit.slice(0, 7)} | ${strategy} | ${SCORE_NAMES.map((n) => format(scoreOf(e.strategies[strategy], n))).join(" | ")} |`);
  }
  out.push("", "Time, in seconds: the graph built (time to index) and the ground truth and scoring, per strategy.", "", "| Repo | Ground truth | Strategy | Graph built | Ground truth and scoring |", "|---|---|---|---|---|");
  for (const e of run.stored.entries) {
    for (const strategy of STRATEGIES) {
      const s = run.seconds[e.repo]?.[strategy];
      if (s !== undefined) out.push(`| ${e.repo} | ${e.groundTruth} | ${strategy} | ${s.graph.toFixed(1)} | ${s.groundTruth.toFixed(1)} |`);
    }
  }
  for (const strategy of STRATEGIES) {
    out.push("", `False negatives by cause, ${strategy}: the ground truth's edges the graph does not have, by the kind of code that hides them.`);
    for (const e of run.stored.entries) {
      const causes = e.strategies[strategy].falseNegativesByCause;
      out.push("", `${e.repo} (${e.language}):${isNotScored(causes) ? ` ${causes.notScored}` : ""}`);
      if (!isNotScored(causes)) for (const [cause, n] of Object.entries(causes)) out.push(`- ${n}: ${cause}`);
    }
  }
  for (const strategy of STRATEGIES) {
    const runtime = run.stored.entries.filter((e) => e.strategies[strategy].runtimeUnmappedByCause !== undefined);
    if (runtime.length > 0) out.push("", `Runtime edges unmapped by cause, ${strategy}: the explicit calls the repo's tests make that map to no node of the graph, not scored.`);
    for (const e of runtime) {
      const causes = e.strategies[strategy].runtimeUnmappedByCause!;
      out.push("", `${e.repo} (${e.language}):${isNotScored(causes) ? ` ${causes.notScored}` : ""}`);
      if (!isNotScored(causes)) for (const [cause, n] of Object.entries(causes)) out.push(`- ${n}: ${cause}`);
    }
  }
  out.push("", "What each strategy needs installed:", "", "| Language | Strategy | Installed |", "|---|---|---|");
  for (const language of [...new Set(run.stored.entries.map((e) => e.language))]) for (const strategy of STRATEGIES) out.push(`| ${language} | ${strategy} | ${INSTALLED[language]?.[strategy] ?? ""} |`);
  return out.join("\n");
}

function readStored(): Stored | null {
  return existsSync(SCORES_FILE) ? (JSON.parse(readFileSync(SCORES_FILE, "utf8")) as Stored) : null;
}

async function main(args: string[]): Promise<number> {
  const write = args.includes("--write");
  const check = args.includes("--check");
  const issue = acceptFallIssue(args);
  if (issue !== null && typeof issue === "object") {
    console.error(issue.error);
    return 2;
  }
  const language = languageArg(args);
  if (language !== null && typeof language === "object") {
    console.error(language.error);
    return 2;
  }
  // Type-based resolution for TypeScript and Python loads its tool from code-graph's tools folder: code-graph's pinned copies are installed first.
  await installPinnedTools();
  const run = await measureAll(language);
  console.log(report(run));
  for (const [repo, lines] of Object.entries(run.detail)) for (const line of lines) console.log(`${repo}: ${line}`);
  const whole = readStored();
  const stored = whole === null ? null : storedOf(whole, language);
  const fell = stored === null ? [] : falls(stored, run.stored);
  const rose = stored === null ? [] : rises(stored, run.stored);
  if (stored === null) console.log(`\nno stored scores yet in ${SCORES_FILE}`);
  for (const r of rose) console.log(`rose: ${r}`);
  for (const f of fell) console.log(`FELL: ${f}`);
  let toWrite = stored === null ? run.stored : carryAccepted(stored, run.stored);
  if (fell.length > 0 && write && issue !== null && stored !== null) {
    const accepted = acceptFalls(stored, run.stored, issue);
    if ("refused" in accepted) {
      for (const r of accepted.refused) console.error(`REFUSED: ${r}`);
      console.error("\nthe falls are not accepted, and the scores are not written.");
      return 1;
    }
    for (const a of accepted.accepted) console.log(`accepted: ${a}`);
    toWrite = accepted.stored;
  } else if (fell.length > 0 && (check || write)) {
    console.error(`\n${fell.length} stored scores fell; the benchmark fails${write ? ", and the scores are not written" : ""}.`);
    return 1;
  }
  if (write) {
    writeFileSync(SCORES_FILE, `${JSON.stringify(mergedInto(whole, toWrite, language), null, 2)}\n`);
    console.log(`\nwrote ${SCORES_FILE}`);
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
