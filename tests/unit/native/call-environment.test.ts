// A call uses the environment as it was when the call began (docs/CODE_GRAPH.md, "Where a language's
// tool comes from"): every program it starts gets that copy, whatever JavaScript writes to
// process.env meanwhile. On Node such a write changes the C environment at once, under a build that
// runs on another thread; on Bun the addon is given process.env before each call.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cliBinaryPath } from "../../../scripts/build-native.ts";
import { BASE_LAYER, buildLayer, openGraphDb, resolveCommit } from "../../../src/index.ts";
import { addonCandidates } from "../../../src/native/index.ts";
import { gitRepo } from "../../lib/project.ts";
import { ensureCliBinary } from "./cli-binary.ts";

setDefaultTimeout(60_000);

const MARK = "CALL_ENVIRONMENT_MARK";
const FILES = { "a.ts": 'import { b } from "./b.ts";\nexport function a(): number {\n  return b();\n}\n', "b.ts": "export function b(): number {\n  return 1;\n}\n" };

let scratch: string;
let repo: string;
let commit: string;
/** A PATH whose `git` notes the mark it was started with, then runs git. */
let noting: string;

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-call-environment-")));
  repo = path.join(scratch, "repo");
  commit = gitRepo(repo, FILES);
  const bin = path.join(scratch, "bin");
  mkdirSync(bin);
  const git = path.join(bin, "git");
  writeFileSync(git, `#!/bin/sh\necho "\${${MARK}-none}" >> '${path.join(scratch, "starts")}'\nexec '${Bun.which("git")}' "$@"\n`);
  chmodSync(git, 0o755);
  noting = `${bin}${path.delimiter}${process.env.PATH}`;
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The marks of git's starts since the last call, each once. */
function marks(): string[] {
  const file = path.join(scratch, "starts");
  if (!existsSync(file)) return [];
  const found = [...new Set(readFileSync(file, "utf8").trim().split("\n"))];
  rmSync(file);
  return found;
}

/** Runs `body` on Node with the addon as `addon`, `build()` a new graph's build, and answers what it returns. */
function onNode(body: string, env: Record<string, string> = {}): unknown {
  const addon = addonCandidates().local.find((file) => existsSync(file));
  const script = path.join(mkdtempSync(path.join(scratch, "node-")), "run.cjs");
  const build = `addon.buildLayer(${JSON.stringify(path.dirname(script))} + "/" + ++builds + ".db", ${JSON.stringify(repo)}, ${JSON.stringify(commit)}, "base", '{"force":true,"strategy":"name-based"}')`;
  writeFileSync(script, `const addon = require(${JSON.stringify(addon)});\nlet builds = 0;\nconst build = () => ${build};\n(async () => {\n${body}\n})().then((answer) => console.log(JSON.stringify(answer)));\n`);
  const run = spawnSync("node", [script], { encoding: "utf8", timeout: 50_000, env: { ...process.env, ...env } });
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  return JSON.parse(run.stdout);
}

// `git` here is a shell script, which Windows does not start.
describe.skipIf(process.platform === "win32")("each git a build starts has the environment of the build's call", () => {
  test("on Node, where a write to process.env changes the C environment at once", () => {
    const files = onNode(
      `process.env.${MARK} = "first";
       const first = build();
       process.env.${MARK} = "second";
       const path = process.env.PATH;
       delete process.env.PATH;
       const { files } = JSON.parse(await first);
       process.env.PATH = path;
       return files;`,
      { PATH: noting },
    );
    expect(files).toBe(2);
    expect(marks()).toEqual(["first"]);
  });

  test("on Node, the next call has a variable changed since", () => {
    onNode(`process.env.${MARK} = "first"; await build(); process.env.${MARK} = "second"; await build(); return null;`, { PATH: noting });
    expect(marks()).toEqual(["first", "second"]);
  });

  test("on Bun, for a write during the build and for the next call", async () => {
    const before = process.env.PATH;
    const db = openGraphDb(path.join(scratch, "bun"));
    try {
      process.env.PATH = noting;
      process.env[MARK] = "first";
      const first = buildLayer(db, repo, commit, BASE_LAYER, { strategy: "name-based", force: true });
      process.env[MARK] = "second";
      await first;
      expect(marks()).toEqual(["first"]);
      expect(resolveCommit(repo, "HEAD")).toBe(commit);
      expect(marks()).toEqual(["second"]);
      delete process.env[MARK];
      await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "name-based", force: true });
      expect(marks()).toEqual(["none"]);
    } finally {
      process.env.PATH = before;
      delete process.env[MARK];
      db.close();
    }
  });

  test("on the command line, each run has the environment it is started with", () => {
    ensureCliBinary();
    for (const mark of ["first", "second"]) {
      const run = spawnSync(cliBinaryPath(), ["index", "--strategy", "name-based", "--force"], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: noting, [MARK]: mark } });
      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
      expect(marks()).toEqual([mark]);
    }
  });
});

test("on Node, no build fails while JavaScript adds and removes variables", () => {
  const failures = onNode(
    `const failures = [];
     for (let i = 0; i < 12; i++) {
       let ended = false;
       let turn = 0;
       // Up to a thousand variables more, then as many fewer: the C environment moves in memory.
       const change = () => {
         for (let j = 0; j < 200 && !ended; j++) {
           const at = turn++ % 2000;
           if (at < 1000) process.env["CHANGING_" + at] = "x".repeat(turn % 90);
           else delete process.env["CHANGING_" + (at - 1000)];
         }
         if (!ended) setImmediate(change);
       };
       const building = build();
       change();
       await building.catch((error) => failures.push(error.message));
       ended = true;
     }
     return failures;`,
  );
  expect(failures).toEqual([]);
});
