// bash's functions in the code graph (trustmybot/tmb#141), read through tree-sitter's bash grammar: every
// named function definition is one function node held by its file, wherever it is written, since bash has
// one flat function namespace (Bash Reference Manual, "Shell Functions"). Each expectation is read off
// bash's own syntax, definition by definition, not off the graph's output.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-bash-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

// Every way bash writes a function, and the places one can be written.
const FORMS = lines(
  "#!/bin/bash", //                                           1
  "# Says hello.", //                                         2
  "greet() { echo hi; }", //                                  3
  "function plain { echo p; }", //                            4
  "function both() { echo b; }", //                           5
  "sub() ( echo sub )", //                                    6
  "loop() for x in 1 2; do echo $x; done", //                 7
  "cond() if true; then echo y; fi", //                       8
  "check() [[ -n $1 ]]", //                                   9
  "sum() (( 1 + 1 ))", //                                     10
  "one() { :; }; two() { :; }", //                            11
  "my-name() { :; }", //                                      12
  "my.name() { :; }", //                                      13
  "my:name() { :; }", //                                      14
  "ns::name() { :; }", //                                     15
  "outer() {", //                                             16
  "  inner() { helper_call; }", //                            17
  "  inner", //                                               18
  "  outer_call", //                                          19
  "}", //                                                     20
  "if true; then", //                                         21
  "  in_if() { if_call; }", //                                22
  "fi", //                                                    23
  "for i in 1; do", //                                        24
  "  in_loop() { :; }", //                                    25
  "done", //                                                  26
  "while false; do in_while() { :; }; done", //               27
  "( in_sub() { sub_call; } )", //                            28
  "{ in_brace() { :; }; }", //                                29
  "case x in x) in_case() { :; } ;; esac", //                 30
  "function multi", //                                        31
  "{", //                                                     32
  "  source ./lib.sh", //                                     33
  "  ./run.sh", //                                            34
  "}", //                                                     35
  "quiet() { :; } > /dev/null", //                            36
  "x=$(in_subst() { :; }; in_subst)", //                      37
);

// Text that only looks like a definition, and one name defined twice.
const NOT_DEFINITIONS = lines(
  "cat <<EOT", //                                             1
  "heredoc_fn() { :; }", //                                   2
  "EOT", //                                                   3
  "cat <<'RAW'", //                                           4
  "raw_heredoc_fn() { :; }", //                               5
  "RAW", //                                                   6
  "echo 'single_fn() { :; }'", //                             7
  'echo "double_fn() { :; }"', //                             8
  "# comment_fn() { :; }", //                                 9
  "echo function word_fn", //                                 10
  "twice() { first_call; }", //                               11
  "twice() { second_call; }", //                              12
);

// Bodies bash takes and tree-sitter-bash 0.25 does not: a for, select, while, until or case command.
const COMPOUND = lines(
  "echo start", //                                            1
  "# Lists each argument.", //                                2
  "each() for x in \"$@\"; do list_call \"$x\"; done", //     3
  "function spin while false; do spin_call; done", //         4
  "count()", //                                               5
  "until true; do :; done", //                                6
  "pick() case $1 in a) pick_call ;; esac", //                7
  "function menu() select x in a b; do :; done", //           8
  "steps() for ((i = 0; i < 2; i++)); do :; done", //         9
  "host() {", //                                              10
  "  guest() while false; do guest_call; done", //            11
  "  host_call", //                                           12
  "}", //                                                     13
  "logged() for x in 1; do :; done > /dev/null", //           14
  "tail_call", //                                             15
);

// A for loop with no in list, its do on the next line: tree-sitter-bash 0.25 reads it.
const FOR_NO_LIST = lines(
  "Function1 () {", //                                        1
  "for Var", //                                               2
  "do", //                                                    3
  '    echo "$Var"', //                                       4
  "done", //                                                  5
  "}", //                                                     6
);

// A [ command with two operands and no operator, which the grammar reads as a test expression it cannot
// parse: each function here is made from its head alone and ends on the line before the next head, or at
// the end of the error.
const TEST_OPERANDS = lines(
  "# Compares each argument.", //                             1
  "compare_each () {", //                                     2
  "for word", //                                              3
  "do", //                                                    4
  "    [ 1 $word 2 ] && each_call", //                        5
  "done", //                                                  6
  "}", //                                                     7
  "", //                                                      8
  "function compare_twice {", //                              9
  "    [ 2 $1 1 ] && twice_call", //                          10
  "}", //                                                     11
  "compare_each 3 -lt", //                                    12
);

// A case pattern with a glob and then a quoted part holding a blank: the grammar's scanner pairs the quotes
// after it wrongly, so the repair leaves the blank out and the body parses.
const CASE_PATTERN = lines(
  "take_flag() {", //                                         1
  '  case "$1" in', //                                        2
  "    --name=*' '*) flag_call ;;", //                        3
  "    '--mode '*) shift ;;", //                              4
  "  esac", //                                                5
  "  echo 'done with flags'", //                              6
  "}", //                                                     7
  "after_flag() {", //                                        8
  "  echo 'after'", //                                        9
  "  after_call", //                                          10
  "}", //                                                     11
);

// Definition text beside bodies the grammar cannot read, and a name an unparsed head defines again, after a
// blank first line, where tree-sitter's root node starts later than the file.
const NEAR_TEXT = lines(
  "", //                                                      1
  "noisy() {", //                                             2
  "  [ a b ]", //                                             3
  "  # comment_head() { :; }", //                             4
  "  echo 'single_head() { :; }'", //                         5
  '  echo "double_head() { :; }"', //                         6
  "  cat <<EOT", //                                           7
  "heredoc_head() { :; }", //                                 8
  "function heredoc_keyword { :; }", //                       9
  "EOT", //                                                   10
  "  echo function word_head", //                             11
  "}", //                                                     12
  "function keyword_parens() {", //                           13
  "  [ x y ]", //                                             14
  "}", //                                                     15
  "noisy() {", //                                             16
  "  [ c d ]", //                                             17
  "}", //                                                     18
);

const UNREAD = { "bin/for.sh": FOR_NO_LIST, "bin/operands.sh": TEST_OPERANDS, "bin/pattern.sh": CASE_PATTERN, "bin/near.sh": NEAR_TEXT };

const FILES = { "bin/forms.sh": FORMS, "bin/not.bash": NOT_DEFINITIONS, "bin/compound.sh": COMPOUND };

async function built(files: Record<string, string>): Promise<Database> {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(project, null);
  await buildLayer(db, project, sha, "a", { force: true, strategy: "name-based" });
  return db;
}

type FunctionRow = { qualified_name: string; start_line: number; end_line: number; parent: string };

function functions(db: Database, file: string): FunctionRow[] {
  return db
    .query(
      `SELECT s.qualified_name, s.start_line, s.end_line, p.kind AS parent
         FROM symbols s LEFT JOIN symbols p ON p.id = s.parent_id
        WHERE s.layer = 'a' AND s.path = ? AND s.kind = 'function' ORDER BY s.start_line, s.qualified_name`,
    )
    .all(file) as FunctionRow[];
}

/** The edges of `kind` written in `file`, as `owner -> name`, owner being the symbol the edge starts at. */
function edges(db: Database, file: string, kind: string): string[] {
  return (
    db
      .query(
        `SELECT s.qualified_name AS owner, s.kind AS skind, e.dst_name AS name
           FROM edges e JOIN symbols s ON s.id = e.src_id
          WHERE e.layer = 'a' AND s.path = ? AND e.kind = ?`,
      )
      .all(file, kind) as { owner: string; skind: string; name: string }[]
  )
    .map((r) => `${r.skind === "file" ? "<file>" : r.owner} -> ${r.name}`)
    .sort();
}

const fn = (qualified_name: string, start_line: number, end_line = start_line): FunctionRow => ({ qualified_name, start_line, end_line, parent: "file" });

describe("bash functions", () => {
  test("every definition form is one function node, held by the file wherever it is written", async () => {
    const db = await built(FILES);
    try {
      expect(functions(db, "bin/forms.sh")).toEqual([
        fn("greet", 3),
        fn("plain", 4),
        fn("both", 5),
        fn("sub", 6),
        fn("loop", 7),
        fn("cond", 8),
        fn("check", 9),
        fn("sum", 10),
        fn("one", 11),
        fn("two", 11),
        fn("my-name", 12),
        fn("my.name", 13),
        fn("my:name", 14),
        fn("ns::name", 15),
        fn("outer", 16, 20),
        fn("inner", 17),
        fn("in_if", 22),
        fn("in_loop", 25),
        fn("in_while", 27),
        fn("in_sub", 28),
        fn("in_brace", 29),
        fn("in_case", 30),
        fn("multi", 31, 35),
        fn("quiet", 36),
        fn("in_subst", 37),
      ]);
    } finally {
      db.close();
    }
  });

  test("a function whose body is a for, select, while, until or case command is one function node held by the file", async () => {
    const db = await built(FILES);
    try {
      expect(functions(db, "bin/compound.sh")).toEqual([
        fn("each", 3),
        fn("spin", 4),
        fn("count", 5, 6),
        fn("pick", 7),
        fn("menu", 8),
        fn("steps", 9),
        fn("host", 10, 13),
        fn("guest", 11),
        fn("logged", 14),
      ]);
      expect(edges(db, "bin/compound.sh", "calls")).toEqual(
        ["<file> -> tail_call", "each -> list_call", "guest -> guest_call", "host -> host_call", "pick -> pick_call", "spin -> spin_call"].sort(),
      );
      const doc = db.query("SELECT doc FROM symbols WHERE layer = 'a' AND qualified_name = 'each'").get() as { doc: string };
      expect(doc.doc).toBe("Lists each argument.");
    } finally {
      db.close();
    }
  });

  test("the calls, sources and runs written in a function's body are its own, nested or not", async () => {
    const db = await built(FILES);
    try {
      const calls = edges(db, "bin/forms.sh", "calls");
      expect(calls).toContain("inner -> helper_call");
      expect(calls).toContain("outer -> inner");
      expect(calls).toContain("outer -> outer_call");
      expect(calls).toContain("in_if -> if_call");
      expect(calls).toContain("in_sub -> sub_call");
      expect(calls).toContain("<file> -> in_subst");
      expect(edges(db, "bin/forms.sh", "sources")).toEqual(["multi -> lib.sh"]);
      expect(edges(db, "bin/forms.sh", "runs")).toEqual(["multi -> run.sh"]);
    } finally {
      db.close();
    }
  });

  test("definition text in a here-document, a quoted string, a comment or a command's words gives no function", async () => {
    const db = await built(FILES);
    try {
      const names = functions(db, "bin/not.bash").map((r) => r.qualified_name);
      for (const none of ["heredoc_fn", "raw_heredoc_fn", "single_fn", "double_fn", "comment_fn", "word_fn", "function"]) {
        expect(names).not.toContain(none);
      }
    } finally {
      db.close();
    }
  });

  // The collector keeps one symbol per kind and name: the first definition is the node, and the body of a
  // later one with that name is read as that node's.
  test("a name defined twice is one function node, at its first definition, owning both bodies' edges", async () => {
    const db = await built(FILES);
    try {
      expect(functions(db, "bin/not.bash")).toEqual([fn("twice", 11)]);
      expect(edges(db, "bin/not.bash", "calls")).toEqual(["twice -> first_call", "twice -> second_call"]);
    } finally {
      db.close();
    }
  });
});

describe("bash functions whose body tree-sitter cannot read", () => {
  test("a for loop with no in list, its do on the next line, is one function node held by the file", async () => {
    const db = await built(UNREAD);
    try {
      expect(functions(db, "bin/for.sh")).toEqual([fn("Function1", 1, 6)]);
    } finally {
      db.close();
    }
  });

  test("a function whose body still does not parse is made from its head, held by the file, with the doc above it", async () => {
    const db = await built(UNREAD);
    try {
      // compare_each ends on the line before the next head; compare_twice at the end of the error, the file's last line.
      expect(functions(db, "bin/operands.sh")).toEqual([fn("compare_each", 2, 8), fn("compare_twice", 9, 12)]);
      const doc = db.query("SELECT doc FROM symbols WHERE layer = 'a' AND path = 'bin/operands.sh' AND qualified_name = 'compare_each'").get() as { doc: string };
      expect(doc.doc).toBe("Compares each argument.");
      // The head's own name is no call; the calls written in each unparsed body are that function's.
      const calls = edges(db, "bin/operands.sh", "calls");
      expect(calls).not.toContain("<file> -> compare_each");
      expect(calls).toContain("compare_each -> each_call");
      expect(calls).toContain("compare_twice -> twice_call");
    } finally {
      db.close();
    }
  });

  test("a case pattern with a glob and a quoted blank is repaired, so both functions parse with their own lines and calls", async () => {
    const db = await built(UNREAD);
    try {
      expect(functions(db, "bin/pattern.sh")).toEqual([fn("take_flag", 1, 7), fn("after_flag", 8, 11)]);
      expect(edges(db, "bin/pattern.sh", "calls")).toEqual(["after_flag -> after_call", "take_flag -> flag_call"]);
    } finally {
      db.close();
    }
  });

  test("definition text in a comment, a string, a here-document or a command's words beside an unparsed body gives no function", async () => {
    const db = await built(UNREAD);
    try {
      // noisy is defined twice: one node, at its first definition.
      expect(functions(db, "bin/near.sh")).toEqual([fn("noisy", 2, 12), fn("keyword_parens", 13, 15)]);
    } finally {
      db.close();
    }
  });
});
