// Why an unresolved Go call has no target, in type-based resolution (the Go module's README, "Why a call
// is unresolved"; CODE_GRAPH.md, "The three states of a call site"): the helper reads each reason off
// go/types' facts at the call, never the call's text:
// - a callee that is a variable no package-level declaration binds (a local, a parameter, a field),
//   or a value that is no name (a call's result, an element, `(*p)`): indirect;
// - a member of a value whose type go/types could not give (invalid): untyped-receiver;
// - a name go/types names no declaration for, one through a package it could not import included, a
//   conversion to a type that declares nothing (`[]byte`), or a file it does not load: no-declaration;
// - an error go/types reports inside the call, or a package with a file that cannot be parsed or
//   one `go list` reports an error for: tool-error;
// - several nodes that hold the declaration alike: ambiguous.
// A conversion to a type declared in a function, or written as no name, as `(*T)(x)`, has no reason
// that is true of it, so it states none. The state of every call is as before: only the reason is
// new. The fixture is a made-up repo of its own; the tests skip without `go`.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { answerCalls, type HelperOutput } from "../../src/languages/go/tool.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
if (!HAS_GO) console.warn("skipped: the tests of go-unresolved-reasons.test.ts that need go: none on PATH");

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

const GO_MOD = lines("module example.test/grove", "", "go 1.22", "", "require example.test/faraway v1.0.0");

const GROVE = lines(
  "package grove", //                                                     1
  "", //                                                                  2
  'import "example.test/faraway"', //                                     3
  "", //                                                                  4
  "type Hook struct{ Cb func() int }", //                                 5
  "", //                                                                  6
  "func one() int { return 1 }", //                                       7
  "", //                                                                  8
  "func bake(n int) int { return n }", //                                 9
  "", //                                                                  10
  "func maker() func() int { return one }", //                            11
  "", //                                                                  12
  "var client faraway.Client", //                                         13
  "", //                                                                  14
  "func Run(f func() int, h Hook, fns map[string]func() int, p *func() int) int {", // 15
  "\tgot := maker()", //                                                  16
  "\ta := f() + h.Cb() + got() + fns[\"k\"]() + (*p)()", //               17
  "\tb := bake(1, 2) + nowhere()", //                                     18
  "\tc := faraway.Reach() + client.Do()", //                              19
  "\td := len([]byte(\"s\")) + one()", //                                 20
  "\ttype local int", //                                                  21
  "\t_ = local(1)", //                                                    22
  "\t_ = (*Hook)(nil)", //                                                23
  "\treturn a + b + c + d", //                                            24
  "}", //                                                                 25
);

// A file the default build configuration leaves out: go/types does not load it.
const SKIPPED = lines("//go:build ignore", "", "package grove", "", "func Skipped() int { return one() }");

// A package with a file that cannot be parsed: its other file's calls are no answers.
const SOUND = lines("package torn", "", "func A() int { return B() }");
const TORN = lines("package torn", "", "func B() int { return 1");

// A folder no module holds whose files name two packages: `go list` reports an error for them.
const LOOSE_A = lines("package one", "", "func Z() int { return Y() }", "", "func Y() int { return 1 }");
const LOOSE_B = lines("package two", "", "func W() int { return 2 }");

type CallRow = { src: string; dst_name: string; line: number; call_state: string; reason: string | null };

let project: string;
let modules: string;
let db: Database;
let rows: CallRow[];

const FILE = "grove/grove.go";

/** The one call named `name` that `src` makes on `line`. */
function call(src: string, name: string, line: number): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name && r.line === line);
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src} on line ${line}: ${JSON.stringify(rows.filter((r) => r.line === line))}`);
  return found[0]!;
}

const unresolved = (reason: string | null) => ({ call_state: "unresolved", reason });

describe.skipIf(!HAS_GO)("type-based resolution for Go: why a call is unresolved", () => {
  beforeAll(async () => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-reasons-")));
    git(project, "init", "-q", "-b", "main");
    // An empty module cache of the test's own: the module the repo needs is not on disk.
    modules = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-gomods-")));
    setEnv("GOMODCACHE", modules);
    const sha = commitFiles(project, {
      ".gitignore": RECORD_IGNORE,
      "grove/go.mod": GO_MOD,
      [FILE]: GROVE,
      "grove/skipped.go": SKIPPED,
      "grove/torn/sound.go": SOUND,
      "grove/torn/torn.go": TORN,
      "loose/a.go": LOOSE_A,
      "loose/b.go": LOOSE_B,
    });
    db = openGraphDb(project, null);
    await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    rows = db
      .query(
        `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, e.call_state, e.reason
           FROM edges e JOIN symbols s ON s.id = e.src_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY e.pos`,
      )
      .all() as CallRow[];
  }, 120_000);

  afterAll(() => {
    db?.close();
    restoreEnv();
    rmSync(project, { recursive: true, force: true });
    rmSync(modules, { recursive: true, force: true });
  });

  test("a call of a parameter, a field or a local is indirect", () => {
    expect(call(`${FILE}:Run`, "f", 17)).toMatchObject(unresolved("indirect"));
    expect(call(`${FILE}:Run`, "Cb", 17)).toMatchObject(unresolved("indirect"));
    expect(call(`${FILE}:Run`, "got", 17)).toMatchObject(unresolved("indirect"));
  });

  test("a call of an element of a parameter, and one whose callee is a value with no name, `(*p)`, are indirect", () => {
    expect(call(`${FILE}:Run`, "fns", 17)).toMatchObject(unresolved("indirect"));
    expect(call(`${FILE}:Run`, "(*p)", 17)).toMatchObject(unresolved("indirect"));
  });

  test("a member of a value whose type go/types could not give is untyped-receiver", () => {
    expect(call(`${FILE}:Run`, "Do", 19)).toMatchObject(unresolved("untyped-receiver"));
  });

  test("a name through a package go/types could not import, and a conversion to a type that declares nothing, are no-declaration", () => {
    expect(call(`${FILE}:Run`, "Reach", 19)).toMatchObject(unresolved("no-declaration"));
    expect(call(`${FILE}:Run`, "[]byte", 20)).toMatchObject(unresolved("no-declaration"));
  });

  test("a call in a file the build leaves out is no-declaration", () => {
    expect(call("grove/skipped.go:Skipped", "one", 5)).toMatchObject(unresolved("no-declaration"));
  });

  test("a call go/types reports an error in is tool-error", () => {
    expect(call(`${FILE}:Run`, "bake", 18)).toMatchObject(unresolved("tool-error"));
    expect(call(`${FILE}:Run`, "nowhere", 18)).toMatchObject(unresolved("tool-error"));
  });

  test("a call in a package with a file that cannot be parsed, or in files `go list` reports an error for, is tool-error", () => {
    expect(call("grove/torn/sound.go:A", "B", 3)).toMatchObject(unresolved("tool-error"));
    expect(call("loose/a.go:Z", "Y", 3)).toMatchObject(unresolved("tool-error"));
  });

  test("a conversion to a type declared in a function, or to `(*T)`, states no reason", () => {
    expect(call(`${FILE}:Run`, "local", 22)).toMatchObject(unresolved(null));
    expect(call(`${FILE}:Run`, "(*Hook)", 23)).toMatchObject(unresolved(null));
  });

  test("a resolved or an external call has no reason, and every other unresolved call states one", () => {
    expect(call(`${FILE}:Run`, "one", 20)).toMatchObject({ call_state: "resolved", reason: null });
    expect(call(`${FILE}:Run`, "len", 20)).toMatchObject({ call_state: "external", reason: null });
    expect(rows.filter((r) => r.call_state !== "unresolved" && r.reason !== null)).toEqual([]);
    const none = rows.filter((r) => r.call_state === "unresolved" && r.reason === null).map((r) => `${r.dst_name}:${r.line}`);
    expect(none.sort()).toEqual(["(*Hook):23", "local:22"]);
  });
});

test("a declaration two nodes of its name hold alike is ambiguous; one no node holds states no reason", () => {
  const out: HelperOutput = {
    go: "go1.22",
    modules: ["."],
    errors: 0,
    firstErrors: [],
    cannotCheck: [],
    loaded: ["a.go"],
    calls: [
      { file: "a.go", pos: 10, off: 10, line: 2, name: "f", callee: "name", kind: "call", answer: { repo: { file: "b.go", line: 3, name: "f", what: "func" } } },
      { file: "a.go", pos: 20, off: 20, line: 2, name: "g", callee: "name", kind: "call", answer: { repo: { file: "b.go", line: 9, name: "g", what: "func" } } },
    ],
  };
  const nodes = [
    { path: "b.go", name: "f", start: 3, end: 5 },
    { path: "b.go", name: "f", start: 3, end: 5 },
  ];
  const calls = [
    { path: "a.go", pos: 10, name: "f" },
    { path: "a.go", pos: 20, name: "g" },
  ];
  expect(answerCalls({ files: new Map(), configs: new Map(), read: () => undefined, nodes, calls } as never, out)).toEqual([
    { state: "unresolved", reason: "ambiguous" },
    { state: "unresolved" },
  ]);
});
