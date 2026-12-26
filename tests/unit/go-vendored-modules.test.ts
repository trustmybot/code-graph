// A Go project that vendors its modules: type-based resolution reads the vendored packages as the go
// command does in the repo ("Modules", "Vendoring", in the Go Modules Reference;
// src/languages/go/README.md, "Vendored packages"). The module cache is empty and the vendored module
// comes from a folder beside the project, through a `replace`, so nothing is downloaded.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../lib/project.ts";

setDefaultTimeout(60_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
if (!HAS_GO) console.warn("skipped: go-vendored-modules.test.ts: no go on PATH");

const ACORN = {
  "go.mod": "module example.test/acorn\n\ngo 1.22\n",
  // The embedded file is one the package needs to be whole.
  "husk/husk.go": 'package husk\n\nimport _ "embed"\n\n//go:embed parts/label.txt\nvar Label string\n\ntype Husk[T any] struct{ kernel T }\n\nfunc New[T any](t T) *Husk[T] { return &Husk[T]{t} }\n\nfunc (h *Husk[T]) Open() T { return h.kernel }\n\ntype Sweeper interface{ Sweep() }\n\ntype Broom struct{}\n\nfunc (Broom) Sweep() {}\n',
  "husk/parts/label.txt": "acorn\n",
};
const REQUIRE = "\nrequire example.test/acorn v1.0.0\n\nreplace example.test/acorn => ";
const mod = (name: string, to: string): string => `module example.test/${name}\n\ngo 1.22\n${REQUIRE}${to}\n`;
// Only the vendored package's own types say that `Open()` gives a `Shed`.
const VISIT = 'package yard\n\nimport "example.test/acorn/husk"\n\ntype Shed struct{}\n\nfunc (s Shed) Sweep() {}\n\nfunc Visit(w husk.Sweeper) {\n\th := husk.New(Shed{})\n\th.Open().Sweep()\n\tw.Sweep()\n}\n';

let scratch: string;
let project: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-vendored-")));
  project = path.join(scratch, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  mkdirSync(path.join(scratch, "modules"));
  setEnv("GOMODCACHE", path.join(scratch, "modules"));
  writeFiles(path.join(scratch, "acorn"), ACORN);
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

function go(dir: string, ...args: string[]): void {
  const run = spawnSync("go", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GOPROXY: "off", GOTOOLCHAIN: "local", GOFLAGS: "" } });
  if (run.status !== 0) throw new Error(`go ${args.join(" ")}: ${run.stderr}`);
}

type Visited = { calls: string[]; note: string | null };

/** Indexes the project's commit: each call of `Visit` in the order written, with its state and target and the note. */
async function visited(commit: string): Promise<Visited> {
  const db = openGraphDb(project, null);
  try {
    const { strategyNote } = await buildLayer(db, project, commit, "b", { strategy: "type-based" });
    const rows = db
      .query(
        `SELECT e.dst_name || ' ' || e.call_state || coalesce(' ' || d.path || ':' || d.qualified_name, '') AS answer
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL AND s.qualified_name = 'Visit' ORDER BY e.pos`,
      )
      .all() as { answer: string }[];
    return { calls: rows.map((r) => r.answer), note: strategyNote };
  } finally {
    db.close();
  }
}

/** Commits the project with these files, and its vendored folder when `ignored` is false. */
const commit = (files: Record<string, string>, ignored = false): string => commitFiles(project, { ".gitignore": `${RECORD_IGNORE}${ignored ? "vendor/\n" : ""}`, ...files });

const READ = (file: string): string[] => ["New external", "Open external", `Sweep resolved ${file}:Shed.Sweep`, "Sweep external"];

/** The project's go.mod and code, vendored in it with `go mod vendor`. */
function vendored(): void {
  writeFiles(project, { "go.mod": mod("yard", "../acorn"), "yard.go": VISIT });
  go(project, "mod", "vendor");
}

describe.skipIf(!HAS_GO)("a Go project that vendors its modules", () => {
  test("a call that needs a vendored package's types resolves, and a call into the package is external", async () => {
    vendored();
    expect(await visited(commit({}))).toEqual({ calls: READ("yard.go"), note: null });
  });

  test("the graph reads no node from the vendored folder, and no may edge leads there", async () => {
    vendored();
    const sha = commit({});
    await visited(sha);
    const db = openGraphDb(project, null);
    try {
      expect(db.query("SELECT DISTINCT path FROM symbols WHERE layer = 'b' AND path LIKE '%.go'").all()).toEqual([{ path: "yard.go" }]);
      const may = "SELECT d.path || ':' || d.qualified_name AS name FROM may_edges m JOIN symbols d ON d.id = m.dst_id WHERE m.layer = 'b'";
      expect(db.query(may).all()).toEqual([{ name: "yard.go:Shed.Sweep" }]);
    } finally {
      db.close();
    }
  });

  test("a vendored folder the graph reads as the repo's code: a call into the package resolves to it", async () => {
    vendored();
    const { calls } = await visited(commit({ ".gitattributes": "vendor/** -linguist-vendored\n" }));
    const husk = "vendor/example.test/acorn/husk/husk.go";
    expect(calls).toEqual([`New resolved ${husk}:New`, `Open resolved ${husk}:Husk.Open`, "Sweep resolved yard.go:Shed.Sweep", `Sweep resolved ${husk}:Sweeper.Sweep`]);
  });

  test("a folder git ignores counts, and vendoring makes the layer out of date with no new commit", async () => {
    writeFiles(project, { "go.mod": mod("yard", "../acorn"), "yard.go": VISIT });
    const sha = commit({}, true);
    expect((await visited(sha)).calls).not.toEqual(READ("yard.go"));
    go(project, "mod", "vendor");
    expect(await visited(sha)).toEqual({ calls: READ("yard.go"), note: null });
    rmSync(path.join(project, "vendor", "example.test"), { recursive: true });
    expect((await visited(sha)).calls).not.toEqual(READ("yard.go"));
  });

  test("a module below the repo's root and one beside it each read their own folder", async () => {
    for (const name of ["one", "two"]) {
      writeFiles(path.join(project, name), { "go.mod": mod(name, "../../acorn"), "yard.go": VISIT });
      go(path.join(project, name), "mod", "vendor");
    }
    const { calls } = await visited(commit({}));
    expect(calls.toSorted()).toEqual([...READ("one/yard.go"), ...READ("two/yard.go")].toSorted());
  });

  test("a workspace reads the folder `go work vendor` writes", async () => {
    writeFiles(project, { "go.work": "go 1.22\n\nuse .\n", "go.mod": mod("yard", "../acorn"), "yard.go": VISIT });
    go(project, "work", "vendor");
    expect(await visited(commit({}))).toEqual({ calls: READ("yard.go"), note: null });
  });

  test("a vendored folder that lies outside the repo is not read", async () => {
    vendored();
    const outside = path.join(scratch, "outside");
    renameSync(path.join(project, "vendor"), outside);
    symlinkSync(outside, path.join(project, "vendor"));
    expect((await visited(commit({}, true))).calls).not.toEqual(READ("yard.go"));
    // Inside the repo a link is followed.
    renameSync(outside, path.join(project, "kept"));
    rmSync(path.join(project, "vendor"));
    symlinkSync("kept", path.join(project, "vendor"));
    expect((await visited(commit({ ".gitattributes": "kept/** linguist-vendored\n" }, true))).calls).toEqual(READ("yard.go"));
  });

  test("vendored modules that are not those go.mod requires cost only the calls into them", async () => {
    vendored();
    writeFiles(project, { "go.mod": mod("yard", "../acorn").replace("v1.0.0", "v1.1.0") });
    const { calls, note } = await visited(commit({}, true));
    expect({ calls, note }).toEqual({ calls: ["New unresolved", "Open unresolved", calls[2]!, "Sweep unresolved"], note: null });
  });
});
