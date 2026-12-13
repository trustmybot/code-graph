// The parity of the Rust build's bash and Perl with the TypeScript modules (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): for each language, the extraction `extractFileNative` gives a file
// equals the one `extractFile` gives the same file, as parseOne in src/build.ts stores it, in value and
// in JSON text. The cases: every file of tests/benchmark/bash-corpus, tests/benchmark/perl_ground_truth.pl,
// the fixtures of tests/unit/bash.test.ts and tests/unit/perl.test.ts, every git-tracked .sh, .bash, .pl
// and .pm file of this repo, and empty and broken files. Each case also asserts what it is there for.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { extractFile } from "../../../src/extract.ts";
import { type Extraction, NODE_LABELS } from "../../../src/languages/contract.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractFileNative, extractSqlNative } from "../../../src/native/index.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["bash"]);
});

/** The TypeScript extraction of a file, as the build stores it (parseOne in src/build.ts). */
function typeScriptExtraction(language: string, file: string, text: string): Extraction {
  const { symbols, edges, exports, statementsNotRead, shapes } = extractFile(parsers, file, language, text);
  return {
    symbols,
    edges,
    ...(exports && exports.length > 0 ? { exports } : {}),
    ...(statementsNotRead ? { statementsNotRead } : {}),
    ...(shapes && shapes.length > 0 ? { shapes } : {}),
  };
}

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns it. */
function expectParity(language: string, file: string, text: string): Extraction {
  return expectSameAnswer(extractFileNative(language, file, text), typeScriptExtraction(language, file, text));
}

/** The qualified names of an extraction's symbols of `kind`. */
const named = (extraction: Extraction, kind: string = NODE_LABELS.function): string[] =>
  extraction.symbols.filter((s) => s.kind === kind).map((s) => s.qualified_name);

/** An extraction's edges of `kind`, as `owner -> name`, `<file>` for the file's own row. */
const edgesOf = (extraction: Extraction, kind: string): string[] =>
  extraction.edges.filter((e) => e.kind === kind).map((e) => `${e.src === 0 ? "<file>" : extraction.symbols[e.src]!.qualified_name} -> ${e.dst_name}`);

/** The git-tracked files of this repo with one of the endings. */
function trackedFiles(...endings: string[]): string[] {
  const run = spawnSync("git", ["ls-files", "-z", ...endings.map((e) => `*${e}`)], { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr}`);
  return run.stdout.split("\0").filter((f) => f !== "");
}

type Case = { name: string; file: string; text: string; functions?: string[]; contains?: string[]; edges?: Record<string, string[]>; globals?: string[] };

/** Asserts parity on a case and what the case is there for. */
function expectCase(language: string, c: Case): void {
  const extraction = expectParity(language, c.file, c.text);
  if (c.functions) expect(named(extraction)).toEqual(c.functions);
  for (const name of c.contains ?? []) expect(named(extraction)).toContain(name);
  for (const [kind, expected] of Object.entries(c.edges ?? {})) expect(edgesOf(extraction, kind)).toEqual(expect.arrayContaining(expected));
  if (c.globals) expect(named(extraction, NODE_LABELS.globalVariable)).toEqual(c.globals);
}

// The fixtures of tests/unit/bash.test.ts, line for line.
const BASH_FIXTURES: Case[] = [
  {
    name: "every way bash writes a function, and the places one can be written",
    file: "bin/forms.sh",
    text: lines(
      "#!/bin/bash",
      "# Says hello.",
      "greet() { echo hi; }",
      "function plain { echo p; }",
      "function both() { echo b; }",
      "sub() ( echo sub )",
      "loop() for x in 1 2; do echo $x; done",
      "cond() if true; then echo y; fi",
      "check() [[ -n $1 ]]",
      "sum() (( 1 + 1 ))",
      "one() { :; }; two() { :; }",
      "my-name() { :; }",
      "my.name() { :; }",
      "my:name() { :; }",
      "ns::name() { :; }",
      "outer() {",
      "  inner() { helper_call; }",
      "  inner",
      "  outer_call",
      "}",
      "if true; then",
      "  in_if() { if_call; }",
      "fi",
      "for i in 1; do",
      "  in_loop() { :; }",
      "done",
      "while false; do in_while() { :; }; done",
      "( in_sub() { sub_call; } )",
      "{ in_brace() { :; }; }",
      "case x in x) in_case() { :; } ;; esac",
      "function multi",
      "{",
      "  source ./lib.sh",
      "  ./run.sh",
      "}",
      "quiet() { :; } > /dev/null",
      "x=$(in_subst() { :; }; in_subst)",
    ),
    contains: ["greet", "loop", "ns::name", "outer", "inner", "in_case", "multi", "in_subst"],
    edges: { calls: ["inner -> helper_call", "outer -> inner", "<file> -> in_subst"], sources: ["multi -> lib.sh"], runs: ["multi -> run.sh"] },
  },
  {
    name: "text that only looks like a definition, and one name defined twice",
    file: "bin/not.bash",
    text: lines(
      "cat <<EOT",
      "heredoc_fn() { :; }",
      "EOT",
      "cat <<'RAW'",
      "raw_heredoc_fn() { :; }",
      "RAW",
      "echo 'single_fn() { :; }'",
      'echo "double_fn() { :; }"',
      "# comment_fn() { :; }",
      "echo function word_fn",
      "twice() { first_call; }",
      "twice() { second_call; }",
    ),
    functions: ["twice"],
    edges: { calls: ["twice -> first_call", "twice -> second_call"] },
  },
  {
    name: "bodies bash takes and tree-sitter-bash 0.25 does not: the repaired heads",
    file: "bin/compound.sh",
    text: lines(
      "echo start",
      "# Lists each argument.",
      'each() for x in "$@"; do list_call "$x"; done',
      "function spin while false; do spin_call; done",
      "count()",
      "until true; do :; done",
      "pick() case $1 in a) pick_call ;; esac",
      "function menu() select x in a b; do :; done",
      "steps() for ((i = 0; i < 2; i++)); do :; done",
      "host() {",
      "  guest() while false; do guest_call; done",
      "  host_call",
      "}",
      "logged() for x in 1; do :; done > /dev/null",
      "tail_call",
    ),
    functions: ["each", "spin", "count", "pick", "menu", "steps", "host", "guest", "logged"],
    edges: { calls: ["<file> -> tail_call", "each -> list_call", "guest -> guest_call", "host -> host_call", "pick -> pick_call", "spin -> spin_call"] },
  },
  {
    name: "a for loop with no in list, its do on the next line",
    file: "bin/for.sh",
    text: lines("Function1 () {", "for Var", "do", '    echo "$Var"', "done", "}"),
    functions: ["Function1"],
  },
  {
    name: "a [ command with two operands and no operator: functions made from their heads",
    file: "bin/operands.sh",
    text: lines(
      "# Compares each argument.",
      "compare_each () {",
      "for word",
      "do",
      "    [ 1 $word 2 ] && each_call",
      "done",
      "}",
      "",
      "function compare_twice {",
      "    [ 2 $1 1 ] && twice_call",
      "}",
      "compare_each 3 -lt",
    ),
    functions: ["compare_each", "compare_twice"],
    edges: { calls: ["compare_each -> each_call", "compare_twice -> twice_call"] },
  },
  {
    name: "a case pattern with a glob and a quoted blank, repaired",
    file: "bin/pattern.sh",
    text: lines(
      "take_flag() {",
      '  case "$1" in',
      "    --name=*' '*) flag_call ;;",
      "    '--mode '*) shift ;;",
      "  esac",
      "  echo 'done with flags'",
      "}",
      "after_flag() {",
      "  echo 'after'",
      "  after_call",
      "}",
    ),
    functions: ["take_flag", "after_flag"],
    edges: { calls: ["take_flag -> flag_call", "after_flag -> after_call"] },
  },
  {
    name: "definition text beside bodies the grammar cannot read, after a blank first line",
    file: "bin/near.sh",
    text: lines(
      "",
      "noisy() {",
      "  [ a b ]",
      "  # comment_head() { :; }",
      "  echo 'single_head() { :; }'",
      '  echo "double_head() { :; }"',
      "  cat <<EOT",
      "heredoc_head() { :; }",
      "function heredoc_keyword { :; }",
      "EOT",
      "  echo function word_head",
      "}",
      "function keyword_parens() {",
      "  [ x y ]",
      "}",
      "noisy() {",
      "  [ c d ]",
      "}",
    ),
    functions: ["noisy", "keyword_parens"],
  },
];

// Cases beside the fixtures: what an empty, a broken or an unusual file gives.
const BASH_EDGES: Case[] = [
  { name: "an empty file", file: "empty.sh", text: "", functions: [] },
  { name: "a file of one blank line", file: "blank.sh", text: "\n", functions: [] },
  {
    name: "a broken file: an unclosed body, quote and here-document",
    file: "broken.sh",
    text: lines("# Half written.", "start() {", '  echo "never closed', "  cat <<EOT", "lost() { :; }", "late_call"),
    contains: [],
  },
  {
    name: "non-ASCII text, CRLF line ends and a banner above a doc",
    file: "wide.sh",
    text: "# ───── héllo 😀 ─────\r\n# --- Tools ---\r\n# Greets 😀 twice.\r\ngreet() { echo 'é😀'; wide_call; }\r\nwide_call\r\n",
    functions: ["greet"],
    edges: { calls: ["greet -> wide_call", "<file> -> wide_call"] },
  },
  {
    name: "a comment inside a body, cut out of its hash",
    file: "comments.sh",
    text: lines("# ====", "# Runs it.", "run() {", "  # inside", "  go_call # after", "}", 'bash ./a/b.sh', ". 'lib/c.sh'"),
    functions: ["run"],
    edges: { calls: ["run -> go_call"], runs: ["<file> -> b.sh"], sources: ["<file> -> c.sh"] },
  },
];

const BASH_CORPUS: Record<string, string[]> = {
  "forms.sh": ["greet", "spaced", "gap", "later", "pick", "ns::name"],
  "not-definitions.sh": ["real"],
  "places.sh": ["outer", "inner", "deepest", "loop_inner", "in_if", "in_while"],
  "unread-case-pattern.sh": ["take_flag", "after_flag", "also_after"],
  "unread-near-text.sh": ["noisy", "keyword_only", "keyword_parens", "last_one"],
  "unread-test-operands.sh": ["first_words", "compare_each", "compare_twice"],
};

describe("bash through the Rust build", () => {
  test("every file of tests/benchmark/bash-corpus extracts as the TypeScript module extracts it", () => {
    const corpus = path.join(ROOT, "tests", "benchmark", "bash-corpus");
    const files = readdirSync(corpus).filter((f) => f.endsWith(".sh"));
    expect(files.sort()).toEqual(Object.keys(BASH_CORPUS).sort());
    for (const file of files) {
      expectCase("bash", { name: file, file: `tests/benchmark/bash-corpus/${file}`, text: readFileSync(path.join(corpus, file), "utf8"), contains: BASH_CORPUS[file] });
    }
  });

  for (const c of BASH_FIXTURES) test(`the bash.test.ts fixture: ${c.name}`, () => expectCase("bash", c));
  for (const c of BASH_EDGES) test(c.name, () => expectCase("bash", c));

  test("every git-tracked bash file of this repo extracts as the TypeScript module extracts it", () => {
    const files = trackedFiles(".sh", ".bash");
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const extraction = expectParity("bash", file, readFileSync(path.join(ROOT, file), "utf8"));
      expect(extraction.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
    }
  });

  test("a string that starts like SQL is read by the SQL module, as the TypeScript module reads it", () => {
    const extraction = expectParity("bash", "seed.sh", 'sqlite3 dock.db "insert into crate_moves (crate_id) values (1)"\n');
    expect(extraction.edges).toContainEqual({ src: 0, kind: "writes_data", dst_name: "crate_moves", line: 1, hint: null, data: "table" });
  });
});

// The fixtures of tests/unit/perl.test.ts, line for line.
const PERL_FIXTURES: Case[] = [
  {
    name: "packages in every form, the forms that declare no function, and text that is not code",
    file: "lib/Shop.pm",
    text: lines(
      "package Shop;",
      "use strict;",
      "",
      "# Weighs a basket.",
      "sub weigh { return 1 }",
      "sub later;",
      "sub typed($$);",
      "sub marked :lvalue;",
      "my $anon = sub { return 2 };",
      "sub Till::open { return 3 }",
      "sub main::helper { 4 }",
      "{",
      "  package Shop::Back;",
      "  sub stock {",
      "    sub restock { 5 }",
      "    return sub { 6 };",
      "  }",
      "}",
      "sub after_block { 7 }",
      "package Shop::Front 1.02 {",
      '  sub greet :prototype($$) ($name, $greeting = "hi {") { 8 }',
      "}",
      "sub price ($x, $y) :lvalue { $x }",
      "my %h = (sub => 1, q => 2);",
      "my $s1 = 'sub single { 1 }';",
      'my $s2 = "sub double { $h{sub} }";',
      "my $s3 = q{sub quoted { 1 }};",
      "my $s4 = qq{sub qquoted { 1 }};",
      "my $re = qr/sub \\w+ \\{/;",
      "(my $t = $s1) =~ s{sub (\\w+) \\{}{sub $1 \\{}g;",
      "my $n = $#ARGV; # sub commented { 1 }",
      'print <<"EOT", <<\'RAW\';',
      "sub heredoc { 1 }",
      "EOT",
      "sub raw_heredoc { 1 }",
      "RAW",
      "print <<~INDENTED;",
      "    sub indented { 1 }",
      "    INDENTED",
      "",
      "=head1 NAME",
      "",
      "sub in_pod { 1 }",
      "",
      "=cut",
      "",
      "sub tally { my $x = 10 / 2; return $x }",
      "BEGIN { open my $fh, '>', 'ran.txt' }",
      "sub END { 1 }",
      "package main;",
      "sub run { 1 }",
      "__END__",
      "sub after_end { 1 }",
    ),
    functions: ["Shop::weigh", "Till::open", "helper", "Shop::Back::stock", "Shop::Back::restock", "Shop::after_block", "Shop::Front::greet", "Shop::price", "Shop::tally", "run"],
  },
  {
    name: "no package statement, two subs on a row, AUTOLOAD, a comma-delimited substitution and a division",
    file: "bin/plain.pl",
    text: lines(
      "#!/usr/bin/perl",
      "use strict;",
      "sub main_one { 1 }",
      "sub one_line { 1 } sub same_line { 2 }",
      "my @list = map { $_ * 2 } (1, 2);",
      "sub last_one {",
      "  my ($x) = @_;",
      "  return $x =~ /\\{/ ? 1 : 0;",
      "}",
      "AUTOLOAD { my $x = 1; $x =~ s,a,{,; return $x }",
      "sub halve { my $x = 4; return int($x / 2) }",
      "sub after_halve { 1 }",
      "__DATA__",
      "sub in_data { 1 }",
    ),
    functions: ["main_one", "one_line", "same_line", "last_one", "AUTOLOAD", "halve", "after_halve"],
  },
  {
    name: "the class feature of Perl 5.38",
    file: "lib/Point.pm",
    text: lines(
      "use v5.38;",
      "use experimental 'class';",
      "class Point 1.0 {",
      "  field $x :param = 0;",
      "  method len { return $x }",
      "  method scaled ($by) { return $x * $by }",
      "  method;",
      "  sub origin { return 0 }",
      "}",
      "class Point::Polar :isa(Point);",
      "method angle { return 0 }",
      "my $m = method { return 1 };",
      "sub make { 1 }",
      "package Plain;",
      "sub plain { 1 }",
    ),
    functions: ["Point::len", "Point::scaled", "Point::origin", "Point::Polar::angle", "Point::Polar::make", "Plain::plain"],
  },
];

const PERL_EDGES: Case[] = [
  { name: "an empty file", file: "empty.pl", text: "", functions: [] },
  {
    name: "a broken file: an unclosed sub, string and POD block",
    file: "broken.pm",
    text: lines("package Broken;", "sub open_ended {", "  my $s = 'never closed;", "sub inner { 1 }", "=pod", "sub in_pod { 1 }"),
    contains: ["Broken::open_ended"],
  },
  {
    name: "constants one by one and in blocks, private names, and docs above them",
    file: "lib/Limits.pm",
    text: lines(
      "package Limits;",
      "# ---- Limits ----",
      "# The most crates.",
      "use constant MAX_CRATES => 10; # per ship",
      "use constant SPLIT => (",
      "  1, 2,",
      ");",
      "# The block's doc.",
      "use constant {",
      "  _HIDDEN => 1,",
      "  # Shown to all.",
      "  'SHOWN' => 2, \"QUOTED\" => [3, 4],",
      "  NESTED => { inner => 5 },",
      "};",
      "use constant MAX_CRATES => 11;",
      "sub _private { MAX_CRATES }",
    ),
    globals: ["MAX_CRATES", "SPLIT", "_HIDDEN", "SHOWN", "QUOTED", "NESTED"],
    functions: ["Limits::_private"],
  },
  {
    name: "non-ASCII text, CRLF line ends and a long signature",
    file: "lib/Wide.pm",
    text: `package Wide;\r\n# Says 😀 hello.\r\nsub héllo { 'é😀' }\r\nsub greet ($a, ${"$b, ".repeat(60)}$z) { 1 }\r\nuse constant WIDE => '😀'; # x\r\n`,
    contains: ["Wide::greet"],
    globals: ["WIDE"],
  },
];

describe("Perl through the Rust build", () => {
  test("tests/benchmark/perl_ground_truth.pl extracts as the TypeScript module extracts it", () => {
    const file = "tests/benchmark/perl_ground_truth.pl";
    expectCase("perl", { name: file, file, text: readFileSync(path.join(ROOT, file), "utf8"), contains: ["package_of", "qualified"] });
  });

  for (const c of PERL_FIXTURES) test(`the perl.test.ts fixture: ${c.name}`, () => expectCase("perl", c));
  for (const c of PERL_EDGES) test(c.name, () => expectCase("perl", c));

  test("every git-tracked Perl file of this repo extracts as the TypeScript module extracts it", () => {
    const files = trackedFiles(".pl", ".pm");
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const extraction = expectParity("perl", file, readFileSync(path.join(ROOT, file), "utf8"));
      expect(extraction.symbols[0]).toMatchObject({ kind: NODE_LABELS.file, qualified_name: file });
    }
  });
});

test("a language rust/extract does not port throws naming those it does", () => {
  expect(() => extractFileNative("kotlin", "x.kt", "")).toThrow("no language module for kotlin in rust/extract; it reads bash, c, cpp, go, java, javascript, perl, python, rust, sql, tsx, typescript and dotenv, ini, json, toml, yaml");
});

test("extractFile reads sql as extractSql does", () => {
  const text = "create table crates (id integer primary key);\nselect id from crates;\n";
  expect(JSON.stringify(extractFileNative("sql", "db/schema.sql", text))).toBe(JSON.stringify(extractSqlNative("db/schema.sql", text)));
});
