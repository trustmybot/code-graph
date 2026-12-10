// Type-based resolution for Go on Go files that no module holds. The go command loads a list of .go
// files of one folder as one package, command-line-arguments ("go help packages"); the helper checks
// a folder's files no module holds the same way, and answers their calls by the same rules as a
// module's: a declaration in a file of the repo resolves, one outside the repo or predeclared is
// external, everything else is unresolved. Each expectation is read off the page, call by call. The
// repos are small made-up ones; nothing is downloaded (GOPROXY=off) and the module cache is empty.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { setEnv, restoreEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
if (!HAS_GO) console.warn("skipped: the tests of go-no-module.test.ts that need go: none on PATH");

let project: string;
let modules: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-gonomod-")));
  git(project, "init", "-q", "-b", "main");
  // An empty module cache of the test's own: a module a file imports is not on disk.
  modules = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-gonomod-mods-")));
  setEnv("GOMODCACHE", modules);
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(modules, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

// A small program in a folder no go.mod holds: two files of one package, and its test.
const KETTLE = lines(
  "package main", //                                             1
  "", //                                                         2
  'import "fmt"', //                                             3
  "", //                                                         4
  "func main() {", //                                            5
  '\tfmt.Println(boil("tea"))', //                               6
  "\tcups := make([]string, 0)", //                              7
  '\tcups = append(cups, fmt.Sprintf("%d", len(cups)))', //      8
  "}", //                                                        9
);

const STOVE = lines(
  "package main", //                                             1
  "", //                                                         2
  'import "strings"', //                                         3
  "", //                                                         4
  "func boil(s string) string { return strings.ToUpper(s) + steam() }", // 5
  "", //                                                         6
  "func steam() string { return string(rune(0x7e)) }", //       7
);

const STOVE_TEST = lines(
  "package main", //                                             1
  "", //                                                         2
  'import "testing"', //                                         3
  "", //                                                         4
  "func TestBoil(t *testing.T) {", //                            5
  '\tif boil("a") == "" {', //                                   6
  '\t\tt.Fatal("empty")', //                                     7
  "\t}", //                                                      8
  "}", //                                                        9
);

// A file the default build configuration leaves out: it is not loaded.
const IGNORED = lines(
  "//go:build ignore", //                                        1
  "", //                                                         2
  "package main", //                                             3
  "", //                                                         4
  "func spare() string { return steam() }", //                   5
);

// A file that imports a module that is not on disk.
const FARAWAY = lines(
  "package main", //                                             1
  "", //                                                         2
  "import (", //                                                 3
  '\t"strings"', //                                              4
  "", //                                                         5
  '\t"example.test/faraway/far"', //                             6
  ")", //                                                        7
  "", //                                                         8
  "func main() {", //                                            9
  "\tfar.Away()", //                                             10
  '\tprintln(strings.TrimSpace(" x "), near())', //              11
  "}", //                                                        12
  "", //                                                         13
  "func near() int { return 1 }", //                             14
);

// Two files of one folder with two package names: they form no package.
const LEFT = lines("package left", "", "func Hand() int { return len(finger()) }", "", 'func finger() string { return "" }');
const RIGHT = lines("package right", "", "func Foot() int { return 2 }");

// A module beside them.
const GO_MOD = lines("module example.test/pantry", "", "go 1.22");
const SHELF = lines(
  "package shelf", //                                            1
  "", //                                                         2
  'import "strconv"', //                                         3
  "", //                                                         4
  "func Count() string { return strconv.Itoa(jars()) }", //      5
  "", //                                                         6
  "func jars() int { return cap(make([]int, 3)) }", //           7
);
const SHELF_PROBE = lines("package shelf", "", "func probe() int { return jars() }");

type CallRow = { src: string; dst_name: string; line: number; dst: string | null; call_state: string };

function calls(db: Database): CallRow[] {
  return db
    .query(
      `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
        WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY s.path, e.pos`,
    )
    .all() as CallRow[];
}

/** The one call named `name` that `src` makes, on `line` when given. */
function call(rows: CallRow[], src: string, name: string, line?: number): CallRow {
  const found = rows.filter((r) => r.src === src && r.dst_name === name && (line === undefined || r.line === line));
  if (found.length !== 1) throw new Error(`${found.length} calls of ${name} in ${src}`);
  return found[0]!;
}

/** Builds the graph of the files, type-based, and returns its calls and the layer's note. */
async function built(files: Record<string, string>): Promise<{ rows: CallRow[]; note: string | null }> {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(project, null);
  try {
    const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
    return { rows: calls(db), note: stats.strategyNote };
  } finally {
    db.close();
  }
}

describe.skipIf(!HAS_GO)("type-based resolution for Go files no module holds", () => {
  test("in a repo with no go.mod, the standard library and predeclared functions are external, and a function of the same folder resolves", async () => {
    const { rows, note } = await built({ "kettle/main.go": KETTLE, "kettle/stove.go": STOVE, "kettle/stove_test.go": STOVE_TEST });
    expect(note).toBeNull();
    const main = "kettle/main.go:main";
    expect(call(rows, main, "boil")).toMatchObject({ dst: "kettle/stove.go:boil", call_state: "resolved" });
    expect(call(rows, main, "Println")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, main, "Sprintf")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, main, "make")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, main, "append")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, main, "len")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, "kettle/stove.go:boil", "ToUpper")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, "kettle/stove.go:boil", "steam")).toMatchObject({ dst: "kettle/stove.go:steam", call_state: "resolved" });
    // The test file is loaded as the go command loads it with the listed files: with its package.
    expect(call(rows, "kettle/stove_test.go:TestBoil", "boil")).toMatchObject({ dst: "kettle/stove.go:boil", call_state: "resolved" });
    expect(call(rows, "kettle/stove_test.go:TestBoil", "Fatal")).toMatchObject({ dst: null, call_state: "external" });
  });

  test("a file the default build configuration leaves out is not loaded: its calls are unresolved", async () => {
    const { rows, note } = await built({ "kettle/main.go": KETTLE, "kettle/stove.go": STOVE, "kettle/spare.go": IGNORED });
    expect(note).toBeNull();
    expect(call(rows, "kettle/spare.go:spare", "steam")).toMatchObject({ dst: null, call_state: "unresolved" });
    expect(call(rows, "kettle/main.go:main", "boil")).toMatchObject({ dst: "kettle/stove.go:boil", call_state: "resolved" });
  });

  test("a repo with a module and Go files outside it answers both, and the module's answers are those it has alone", async () => {
    const module = { "pantry/go.mod": GO_MOD, "pantry/shelf/shelf.go": SHELF, "pantry/shelf/testdata/probe.go": SHELF_PROBE };
    const alone = await built(module);
    rmSync(project, { recursive: true, force: true });
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-gonomod-")));
    git(project, "init", "-q", "-b", "main");
    const both = await built({ ...module, "kettle/main.go": KETTLE, "kettle/stove.go": STOVE });
    expect(both.note).toBeNull();
    const inModule = (rows: CallRow[]) => rows.filter((r) => r.src.startsWith("pantry/"));
    expect(inModule(both.rows)).toEqual(inModule(alone.rows));
    expect(call(both.rows, "pantry/shelf/shelf.go:Count", "jars")).toMatchObject({ dst: "pantry/shelf/shelf.go:jars", call_state: "resolved" });
    expect(call(both.rows, "pantry/shelf/shelf.go:Count", "Itoa")).toMatchObject({ dst: null, call_state: "external" });
    // A file the module holds that its packages do not load stays unresolved, as before.
    expect(call(both.rows, "pantry/shelf/testdata/probe.go:probe", "jars")).toMatchObject({ dst: null, call_state: "unresolved" });
    expect(call(both.rows, "kettle/main.go:main", "boil")).toMatchObject({ dst: "kettle/stove.go:boil", call_state: "resolved" });
    expect(call(both.rows, "kettle/main.go:main", "Println")).toMatchObject({ dst: null, call_state: "external" });
  });

  test("a file outside any module that imports a module not on disk leaves those calls unresolved, downloads nothing, and keeps type-based resolution", async () => {
    const { rows, note } = await built({ "far/main.go": FARAWAY, "kettle/main.go": KETTLE, "kettle/stove.go": STOVE });
    expect(note).toBeNull();
    const main = "far/main.go:main";
    expect(call(rows, main, "Away")).toMatchObject({ dst: null, call_state: "unresolved" });
    // The calls the type checker can still answer keep their answers.
    expect(call(rows, main, "TrimSpace")).toMatchObject({ dst: null, call_state: "external" });
    expect(call(rows, main, "near")).toMatchObject({ dst: "far/main.go:near", call_state: "resolved" });
    expect(call(rows, "kettle/main.go:main", "boil")).toMatchObject({ dst: "kettle/stove.go:boil", call_state: "resolved" });
    expect(readdirSync(modules).filter((f) => f !== "cache")).toEqual([]);
  });

  test("a folder whose files have two package names is unresolved and does not make the repo fall back to name-based resolution", async () => {
    const { rows, note } = await built({ "limbs/left.go": LEFT, "limbs/right.go": RIGHT, "kettle/main.go": KETTLE, "kettle/stove.go": STOVE });
    expect(note).toBeNull();
    expect(call(rows, "limbs/left.go:Hand", "finger")).toMatchObject({ dst: null, call_state: "unresolved" });
    expect(call(rows, "kettle/main.go:main", "boil")).toMatchObject({ dst: "kettle/stove.go:boil", call_state: "resolved" });
  });
});
