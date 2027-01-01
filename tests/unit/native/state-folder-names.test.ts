// The names code-graph uses in a state folder: the package exports them as one list,
// STATE_FOLDER_NAMES, so a host that removes its state folder knows which are code-graph's. No code
// may name an entry of a state folder that the list lacks: the sources are read for each path made
// in one, and a build fills one.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, machinePlaces, openGraphDb, STATE_FOLDER_NAMES } from "../../../src/index.ts";
import { privateStateDir } from "../../lib/private-folder.ts";
import { gitRepo } from "../../lib/project.ts";
import { ROOT } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

/** What a path made in a state folder names there, as the source writes it: Rust's `join` of parts and `Path::join`, TypeScript's `path.join`, and a text with the folder in it. */
const NAMED = [
  /\bjoin\(\s*&\[\s*&?(?:\w+\.)*state_dir\s*,\s*([^,\]]+?)\s*[,\]]/g,
  /\b(?:\w+\.)*state(?:_dir)?\s*\.join\(\s*([^()]+?)\s*\)/g,
  /\bPath::new\(\s*&?(?:\w+\.)*state_dir\s*\)\s*\.join\(\s*([^()]+?)\s*\)/g,
  /\bjoin\(\s*(?:\w+\.)*stateDir\s*,\s*([^,()]+?)\s*[,)]/g,
  /\{(?:\w+\.)*(?:state_dir|stateDir)\}[/\\]+([^"`]+)/g,
];

const namedIn = (source: string): string[] => NAMED.flatMap((form) => [...source.matchAll(form)].map((found) => found[1]!));

/** The code of each source file of the Rust crates and of src/, less a Rust file's tests, which end it. */
const SOURCES = ["rust", "src"]
  .flatMap((folder) => [...new Bun.Glob("**/*.{rs,ts}").scanSync({ cwd: path.join(ROOT, folder) })].map((file) => path.join(folder, file)))
  .filter((file) => !/(^|[/\\])(target|tests)[/\\]|_tests\.rs$/.test(file))
  .map((file) => readFileSync(path.join(ROOT, file), "utf8").split(/^#\[cfg\(test\)\]\s*(?:pub )?mod /m)[0]!);

/** The value of each constant the sources give a text. */
const CONSTANTS = new Map(SOURCES.flatMap((source) => [...source.matchAll(/\bconst (\w+)(?:: &str)? = "([^"]*)";/g)].map((found) => [found[1]!, found[2]!] as const)));

describe("the names code-graph uses in a state folder", () => {
  test("each path the sources make in one is named by a constant whose name the list holds, and each name of the list is used", () => {
    const names = SOURCES.flatMap(namedIn).map((name) => CONSTANTS.get(name) ?? name);
    expect([...new Set(names)].sort()).toEqual([...STATE_FOLDER_NAMES].sort());
  });

  test("the check reads a name in each form", () => {
    const forms = [
      "join(&[&places.state_dir, NAME])",
      "join(&[\n        state_dir,\n        NAME,\n    ])",
      "self.state_dir.join(NAME)",
      "state.join(NAME)",
      "Path::new(&places.state_dir).join(NAME)",
      "path.join(places.stateDir, NAME)",
      'format!("{state_dir}/NAME")',
      "`${places.stateDir}/NAME`",
    ];
    expect(forms.map(namedIn)).toEqual(forms.map(() => ["NAME"]));
  });

  // The tool is a shell script, which Windows does not start.
  test.skipIf(process.platform === "win32")("a build that starts a language tool leaves no other name there", async () => {
    const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-state-names-")));
    try {
      const repo = path.join(scratch, "repo");
      const commit = gitRepo(repo, { "app.py": "def f():\n    f()\n" });
      const tool = path.join(scratch, "pyrefly");
      writeFileSync(tool, '#!/bin/sh\nif [ "$1" = --version ]; then echo "pyrefly 99.0.0"; exit 0; fi\nexit 1\n');
      chmodSync(tool, 0o755);
      const stateDir = privateStateDir();
      writeFileSync(path.join(stateDir, "tools.json"), JSON.stringify({ install: false, paths: { pyrefly: tool } }));
      const db = openGraphDb(repo);
      try {
        await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places: { ...machinePlaces(), stateDir } });
      } finally {
        db.close();
      }
      const left = readdirSync(stateDir);
      expect(left).toContain("scratch");
      expect(left.filter((name) => !STATE_FOLDER_NAMES.includes(name))).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
