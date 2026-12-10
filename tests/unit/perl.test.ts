// Perl's functions in the code graph (trustmybot/tmb#141), read by patterns: every named sub with a body is
// one function node named for the package in force where it is written (perlsub, perlmod, perlclass), and
// the graph's functions match those of a second, independent parser, PPI, one to one. Each expectation is
// read off Perl's own syntax, sub by sub, not off the graph's output. The fixtures are small files of their own.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { perlGroundTruth, ppiFound } from "../benchmark/perl.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-perl-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

// Packages in every form, the forms that declare no function, and text that is not code.
const SHOP = lines(
  "package Shop;", //                                                        1
  "use strict;", //                                                          2
  "", //                                                                     3
  "# Weighs a basket.", //                                                   4
  "sub weigh { return 1 }", //                                               5
  "sub later;", //                                                           6
  "sub typed($$);", //                                                       7
  "sub marked :lvalue;", //                                                  8
  "my $anon = sub { return 2 };", //                                         9
  "sub Till::open { return 3 }", //                                          10
  "sub main::helper { 4 }", //                                               11
  "{", //                                                                    12
  "  package Shop::Back;", //                                                13
  "  sub stock {", //                                                        14
  "    sub restock { 5 }", //                                                15
  "    return sub { 6 };", //                                                16
  "  }", //                                                                  17
  "}", //                                                                    18
  "sub after_block { 7 }", //                                                19
  "package Shop::Front 1.02 {", //                                           20
  '  sub greet :prototype($$) ($name, $greeting = "hi {") { 8 }', //         21
  "}", //                                                                    22
  "sub price ($x, $y) :lvalue { $x }", //                                    23
  "my %h = (sub => 1, q => 2);", //                                          24
  "my $s1 = 'sub single { 1 }';", //                                         25
  'my $s2 = "sub double { $h{sub} }";', //                                   26
  "my $s3 = q{sub quoted { 1 }};", //                                        27
  "my $s4 = qq{sub qquoted { 1 }};", //                                      28
  "my $re = qr/sub \\w+ \\{/;", //                                           29
  "(my $t = $s1) =~ s{sub (\\w+) \\{}{sub $1 \\{}g;", //                     30
  "my $n = $#ARGV; # sub commented { 1 }", //                                31
  "print <<\"EOT\", <<'RAW';", //                                            32
  "sub heredoc { 1 }", //                                                    33
  "EOT", //                                                                  34
  "sub raw_heredoc { 1 }", //                                                35
  "RAW", //                                                                  36
  "print <<~INDENTED;", //                                                   37
  "    sub indented { 1 }", //                                               38
  "    INDENTED", //                                                         39
  "", //                                                                     40
  "=head1 NAME", //                                                          41
  "", //                                                                     42
  "sub in_pod { 1 }", //                                                     43
  "", //                                                                     44
  "=cut", //                                                                 45
  "", //                                                                     46
  "sub tally { my $x = 10 / 2; return $x }", //                              47
  "BEGIN { open my $fh, '>', 'ran.txt' }", //                                48
  "sub END { 1 }", //                                                        49
  "package main;", //                                                        50
  "sub run { 1 }", //                                                        51
  "__END__", //                                                              52
  "sub after_end { 1 }", //                                                  53
);

// No package statement: every name is bare. Two subs on one row, braces in a block and in a regex, AUTOLOAD
// written without `sub` (perlsub), a substitution delimited by commas, and a division after the variable `$x`.
const PLAIN = lines(
  "#!/usr/bin/perl", //                                  1
  "use strict;", //                                      2
  "sub main_one { 1 }", //                               3
  "sub one_line { 1 } sub same_line { 2 }", //           4
  "my @list = map { $_ * 2 } (1, 2);", //                5
  "sub last_one {", //                                   6
  "  my ($x) = @_;", //                                  7
  "  return $x =~ /\\{/ ? 1 : 0;", //                    8
  "}", //                                                9
  "AUTOLOAD { my $x = 1; $x =~ s,a,{,; return $x }", //  10
  "sub halve { my $x = 4; return int($x / 2) }", //      11
  "sub after_halve { 1 }", //                            12
  "__DATA__", //                                         13
  "sub in_data { 1 }", //                                14
);

// The class feature of Perl 5.38 (perlclass): `class Name {…}` and `class Name;` are packages, and a
// `method` in one is a function of it.
const POINT = lines(
  "use v5.38;", //                                       1
  "use experimental 'class';", //                        2
  "class Point 1.0 {", //                                3
  "  field $x :param = 0;", //                           4
  "  method len { return $x }", //                       5
  "  method scaled ($by) { return $x * $by }", //        6
  "  method;", //                                        7
  "  sub origin { return 0 }", //                        8
  "}", //                                                9
  "class Point::Polar :isa(Point);", //                  10
  "method angle { return 0 }", //                        11
  "my $m = method { return 1 };", //                     12
  "sub make { 1 }", //                                   13
  "package Plain;", //                                   14
  "sub plain { 1 }", //                                  15
);

const FILES = { "lib/Shop.pm": SHOP, "bin/plain.pl": PLAIN };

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

const placed = (rows: FunctionRow[]): string[] => rows.map((r) => `${r.qualified_name}@${r.start_line}`).sort();

describe("Perl functions", () => {
  test("a named sub with a body is one function, named Package::name for the package in force where it is written", async () => {
    const db = await built(FILES);
    try {
      expect(functions(db, "lib/Shop.pm")).toEqual([
        { qualified_name: "Shop::weigh", start_line: 5, end_line: 5, parent: "file" },
        { qualified_name: "Till::open", start_line: 10, end_line: 10, parent: "file" },
        { qualified_name: "helper", start_line: 11, end_line: 11, parent: "file" },
        { qualified_name: "Shop::Back::stock", start_line: 14, end_line: 17, parent: "file" },
        // A named sub inside another sub's body is still a name of its package, held by the file.
        { qualified_name: "Shop::Back::restock", start_line: 15, end_line: 15, parent: "file" },
        { qualified_name: "Shop::after_block", start_line: 19, end_line: 19, parent: "file" },
        { qualified_name: "Shop::Front::greet", start_line: 21, end_line: 21, parent: "file" },
        { qualified_name: "Shop::price", start_line: 23, end_line: 23, parent: "file" },
        { qualified_name: "Shop::tally", start_line: 47, end_line: 47, parent: "file" },
        { qualified_name: "run", start_line: 51, end_line: 51, parent: "file" },
      ]);
      expect(functions(db, "bin/plain.pl")).toEqual([
        { qualified_name: "main_one", start_line: 3, end_line: 3, parent: "file" },
        { qualified_name: "one_line", start_line: 4, end_line: 4, parent: "file" },
        { qualified_name: "same_line", start_line: 4, end_line: 4, parent: "file" },
        { qualified_name: "last_one", start_line: 6, end_line: 9, parent: "file" },
        { qualified_name: "AUTOLOAD", start_line: 10, end_line: 10, parent: "file" },
        { qualified_name: "halve", start_line: 11, end_line: 11, parent: "file" },
        { qualified_name: "after_halve", start_line: 12, end_line: 12, parent: "file" },
      ]);
    } finally {
      db.close();
    }
  });

  test("a forward declaration, an anonymous sub, a special block, and sub text in POD, a comment, a string, a here-document or after __END__ give no function", async () => {
    const db = await built(FILES);
    try {
      const names = [...functions(db, "lib/Shop.pm"), ...functions(db, "bin/plain.pl")].map((r) => r.qualified_name.replace(/^.*::/, ""));
      for (const none of ["later", "typed", "marked", "single", "double", "quoted", "qquoted", "commented", "heredoc", "raw_heredoc", "indented", "in_pod", "END", "BEGIN", "after_end", "in_data"]) {
        expect(names).not.toContain(none);
      }
      expect(functions(db, "lib/Shop.pm").filter((r) => r.start_line === 9 || r.start_line === 16)).toEqual([]);
    } finally {
      db.close();
    }
  });

  // PPI 1.270 does not know the class feature: it reads `class Point 1.0 {…}` as a call with a hash and
  // finds no sub inside, and `method` as a bareword. So this fixture stays out of the comparison with PPI,
  // and its functions are proven by the expectation written here.
  test("a method, and a sub, in a class of the class feature are functions named Class::name", async () => {
    const db = await built({ "lib/Point.pm": POINT });
    try {
      expect(placed(functions(db, "lib/Point.pm"))).toEqual(
        ["Point::len@5", "Point::scaled@6", "Point::origin@8", "Point::Polar::angle@11", "Point::Polar::make@13", "Plain::plain@15"].sort(),
      );
    } finally {
      db.close();
    }
  });
});

describe("PPI, a second parser", () => {
  test.skipIf(!ppiFound())("every named sub with a body PPI finds is one function of the graph, by qualified name and start line, and the graph has no other (skipped when perl -MPPI -e1 fails)", async () => {
    const db = await built(FILES);
    try {
      const ref = perlGroundTruth(project, Object.keys(FILES));
      for (const file of Object.keys(FILES)) {
        const answer = ref.files[file];
        if (answer === undefined || "error" in answer) throw new Error(`PPI cannot read ${file}: ${JSON.stringify(answer)}`);
        expect({ file, functions: placed(functions(db, file)) }).toEqual({ file, functions: [...answer.functions].sort() });
      }
      // PPI only parses: the fixture's BEGIN block, which would write ran.txt if it ran, never did.
      expect(existsSync(path.join(project, "ran.txt"))).toBe(false);
    } finally {
      db.close();
    }
  });
});
