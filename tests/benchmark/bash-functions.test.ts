// bash's functions in the code graph against shfmt, a second parser (trustmybot/tmb#141): over the shell files
// written for this test in bash-corpus/ and the repo's own `.sh` and `.bash` files, every function definition
// shfmt finds is one function node of the graph, by name and start line, and the graph has no other. A file
// shfmt cannot parse is reported and left out of the comparison, not counted as a miss.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { bashGroundTruth, shfmtFound } from "./bash.ts";

setDefaultTimeout(30_000);

const REPO = path.resolve(import.meta.dir, "../..");
const CORPUS = path.join(import.meta.dir, "bash-corpus");

/** The corpus: the fixture files of bash-corpus/ and the repo's own shell files, as paths relative to the repo. */
function corpus(): string[] {
  const fixtures = readdirSync(CORPUS)
    .filter((f) => /\.(sh|bash)$/.test(f))
    .map((f) => path.relative(REPO, path.join(CORPUS, f)));
  const own = git(REPO, "ls-files", "--", "*.sh", "*.bash").split("\n").filter(Boolean);
  return [...new Set([...fixtures, ...own])].sort();
}

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-bash-cover-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

function functionsOf(db: Database, file: string): string[] {
  return (
    db.query("SELECT qualified_name, start_line FROM symbols WHERE layer = 'a' AND path = ? AND kind = 'function'").all(file) as {
      qualified_name: string;
      start_line: number;
    }[]
  )
    .map((r) => `${r.qualified_name}@${r.start_line}`)
    .sort();
}

if (!shfmtFound()) console.warn("skipped: shfmt, a second parser: no shfmt on PATH");

describe("shfmt, a second parser", () => {
  test.skipIf(!shfmtFound())("every function definition shfmt finds in the corpus is one function node of the graph, by name and start line, and the graph has no other (skipped when shfmt is not on PATH)", async () => {
    const files = corpus();
    const ref = bashGroundTruth(REPO, files);
    const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...Object.fromEntries(files.map((f) => [f, readFileSync(path.join(REPO, f), "utf8")])) });
    const db = openGraphDb(project, null);
    try {
      await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
      const unparsed: string[] = [];
      const missing: string[] = [];
      const extra: string[] = [];
      let functions = 0;
      for (const file of files) {
        const answer = ref.files[file]!;
        if ("error" in answer) {
          unparsed.push(`${file}: ${answer.error}`);
          continue;
        }
        const expected = new Set(answer.functions);
        const found = new Set(functionsOf(db, file));
        functions += expected.size;
        for (const f of expected) if (!found.has(f)) missing.push(`${file} ${f}`);
        for (const f of found) if (!expected.has(f)) extra.push(`${file} ${f}`);
      }
      console.log(
        `shfmt ${ref.version}: ${files.length - unparsed.length} files, ${functions} functions, ${missing.length} missing, ${extra.length} extra, ${unparsed.length} files shfmt could not parse${unparsed.length ? `\n  ${unparsed.join("\n  ")}` : ""}`,
      );
      expect({ missing, extra }).toEqual({ missing: [], extra: [] });
      // The corpus's fixtures hold every definition form, so the comparison is never empty.
      expect(functions).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});
