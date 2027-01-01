// The graph database a host gives a GraphSession: open, of either runtime's SQLite library, or by
// path. The session answers from that file or refuses it, never from another graph. Each case runs
// in a process of the runtime whose library it is, as the package's bundle runs there, since a test
// loads no SQLite library but the addon's in its own process (one-sqlite-library.test.ts).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADDON_ENV, BASE_LAYER, buildLayer, openGraphDb } from "../../../src/index.ts";
import { addonCandidates } from "../../../src/native/index.ts";
import { commitFiles, gitRepo } from "../../lib/project.ts";
import { ROOT } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

/** Each runtime with the code that gives its SQLite library's class as `Sqlite`. */
const RUNTIMES = [
  {
    runtime: "node",
    library:
      'const { DatabaseSync: Sqlite } = await import("node:sqlite");',
  },
  {
    runtime: "bun",
    library:
      'const { Database: Sqlite } = await import("bun:sqlite");',
  },
];

const exporting = (name: string): string => `export function ${name}(): number {\n  return 1;\n}\n`;

let scratch: string;
/** A repo whose own graph holds `ownTotal`. */
let repo: string;
/** The same repo's commits, in a clone with no graph. */
let bare: string;
let commits: [string, string];
/** A graph file of the host's, away from both, that holds `hostTotal`. */
let hostFile: string;
let bundle: string;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-host-database-")));
  const graphOf = async (folder: string, commit: string): Promise<string> => {
    const db = openGraphDb(folder);
    try {
      await buildLayer(db, folder, commit, BASE_LAYER, { strategy: "name-based" });
      return db.filename;
    } finally {
      db.close();
    }
  };
  repo = path.join(scratch, "repo");
  const first = gitRepo(repo, { ".gitignore": ".code-graph/\n", "src/own.ts": exporting("ownTotal") });
  commits = [first, commitFiles(repo, { "src/later.ts": exporting("later") }, "later")];
  bare = path.join(scratch, "bare");
  spawnSync("git", ["clone", "-q", repo, bare]);
  await graphOf(repo, commits[1]);
  const host = path.join(scratch, "host");
  hostFile = await graphOf(host, gitRepo(host, { "src/host.ts": exporting("hostTotal") }));
  const built = await Bun.build({ entrypoints: [path.join(ROOT, "src", "mcp", "index.ts")], outdir: path.join(scratch, "dist"), target: "node", format: "esm" });
  bundle = built.outputs[0]!.path;
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Runs `body` in `runtime` with the package's `GraphSession`, its library as `Sqlite` and the host's file as `file`, and answers what it returns. */
function inRuntime({ runtime, library }: (typeof RUNTIMES)[number], body: string): unknown {
  const addon = addonCandidates().local.find((file) => existsSync(file))!;
  const script = path.join(mkdtempSync(path.join(scratch, "run-")), "run.mjs");
  const known = { repo, bare, commits, file: hostFile };
  writeFileSync(
    script,
    `import { GraphSession } from ${JSON.stringify(bundle)};\n${library}\nconst { repo, bare, commits, file } = ${JSON.stringify(known)};\nconsole.log(JSON.stringify(await (async () => {\n${body}\n})()));\n`,
  );
  const run = spawnSync(runtime, [script], { encoding: "utf8", timeout: 50_000, env: { ...process.env, [ADDON_ENV]: addon } });
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  return JSON.parse(run.stdout);
}

for (const where of RUNTIMES) {
  describe(`a database open in ${where.runtime}:sqlite`, () => {
    test("is the one the session answers from, and stays open", () => {
      const answer = inRuntime(
        where,
        `const db = new Sqlite(file);
         const session = new GraphSession(repo, { db });
         const { hits } = JSON.parse((await session.call("code_graph_find", { query: "total" })).content[0].text);
         return { files: hits.map((hit) => hit.path), open: db.prepare("SELECT count(*) AS n FROM layers").get().n > 0 };`,
      );
      expect(answer).toEqual({ files: ["src/host.ts"], open: true });
    });

    test("is the one code_graph_diff writes, and the repo's own is not made", () => {
      const answer = inRuntime(
        where,
        `const db = new Sqlite(file);
         const { isError = false } = await new GraphSession(bare, { db }).call("code_graph_diff", { base: commits[0], candidate: commits[1], strategy: "name-based" });
         return { isError, layers: db.prepare("SELECT count(*) AS n FROM layers").get().n };`,
      );
      expect(answer).toEqual({ isError: false, layers: 3 });
      expect(readdirSync(bare)).not.toContain(".code-graph");
    });

    test("is refused when it has no file: one in memory and a temporary one", () => {
      const answer = inRuntime(
        where,
        `return [":memory:", ""].map((name) => {
           try {
             new GraphSession(bare, { db: new Sqlite(name) });
             return "taken";
           } catch (error) {
             return error.message;
           }
         });`,
      );
      expect(answer).toEqual(Array(2).fill(expect.stringContaining("names no file")));
      expect(readdirSync(bare)).not.toContain(".code-graph");
    });
  });
}

test("what names no database file is refused: an object of neither library, null, and an empty path", () => {
  const refused = inRuntime(
    RUNTIMES[0]!,
    `const given = [{}, { name: file }, { filename: 7 }, { location: file }, { location: () => undefined }, 7, null, ""];
     return given.map((db) => {
       try {
         new GraphSession(repo, { db });
         return "taken";
       } catch (error) {
         return error.message;
       }
     });`,
  );
  expect(refused).toEqual(Array(8).fill(expect.stringContaining("names no file")));
});
