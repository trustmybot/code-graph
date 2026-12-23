// The Rust build's file choice (docs/RUST_MIGRATION.md, "Step 2: the build, by name"): for a repo and
// a ref, `fileChoice` lists each file of the commit with the path, Linguist languages, reading module
// (or none, and why not) and vendored and generated marks `planCommit` in the deleted src/build.ts
// decided. The TypeScript answers are frozen in tests/fixtures/expected/unit/native/file-choice.json
// (tests/lib/frozen.ts). Cases: this repo at the commit the answers were frozen at and its parent;
// temp repos for `.gitattributes` overrides, names with no extension, shebangs, links, submodules,
// non-ASCII and spaced paths, large files, an empty repo and a bad ref; the string literals of the
// deleted Linguist unit tests and every heuristic pattern of Linguist's data, both saved in
// tests/fixtures/file-choice/linguist-cases.json; and the language list and the modules the choice
// rests on.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { frozenAnswers } from "../../lib/frozen.ts";
import { type CommitChoice, type FileChoice, native, nativeFileChoice } from "./file-choice.ts";
import { FROZEN_COMMIT, FROZEN_COMMIT_SKIP, frozenRepo } from "./frozen-commit.ts";
import { ensureNativeAddon, ROOT } from "./parity.ts";

setDefaultTimeout(120_000);

// Fixed dates make the temp repos' commits the ones whose choice was frozen.
process.env.GIT_AUTHOR_DATE = "2026-12-01T00:00:00Z";
process.env.GIT_COMMITTER_DATE = "2026-12-01T00:00:00Z";

const frozen = frozenAnswers(import.meta.path);

/** The deleted Linguist unit tests' double-quoted string literals, as JavaScript read them, and each pattern of heuristics.yml by its YAML source. */
const LINGUIST_CASES = JSON.parse(readFileSync(path.join(ROOT, "tests", "fixtures", "file-choice", "linguist-cases.json"), "utf8")) as { literals: string[]; patterns: string[] };

let scratch = "";

beforeAll(() => {
  ensureNativeAddon();
  scratch = mkdtempSync(path.join(tmpdir(), "file-choice-"));
});

afterAll(() => {
  if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A file of a temp repo: its text or bytes, a link to a target, or a submodule at a commit. */
type Content = string | Buffer | { link: string } | { submodule: string };

let repos = 0;

/** A new git repository holding `files` in one commit, or none when `files` is null. */
function repo(files: Record<string, Content> | null): string {
  const dir = path.join(scratch, `repo-${repos++}`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  if (files === null) return dir;
  for (const [file, content] of Object.entries(files)) {
    if (typeof content === "object" && "submodule" in content) {
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${content.submodule},${file}`);
      continue;
    }
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    if (typeof content === "object" && "link" in content) symlinkSync(content.link, path.join(dir, file));
    else writeFileSync(path.join(dir, file), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}

/** Asserts the native choice is the frozen TypeScript one under `name`, and returns it by path. */
function expectSameChoice(name: string, dir: string, ref?: string): Map<string, FileChoice> {
  const answer = nativeFileChoice(dir, ref);
  frozen.expect(name, answer);
  return new Map(answer.files.map((f) => [f.path, f]));
}

describe("a commit's files are chosen as the TypeScript chooses them", () => {
  if (FROZEN_COMMIT_SKIP) console.warn(`skipped: this repo's file choice in file-choice.test.ts: ${FROZEN_COMMIT_SKIP}`);
  test.skipIf(FROZEN_COMMIT_SKIP !== null)("this repo at the frozen commit", () => {
    const files = expectSameChoice("this repo at the frozen commit", frozenRepo(), FROZEN_COMMIT);
    expect(files.get("src/build.ts")?.module).toBe("typescript");
    expect(files.get("rust/build/src/lib.rs")?.module).toBe("rust");
    expect(files.get("bun.lock")?.leftOut).toBe("lockfiles");
    expect([...files.values()].some((f) => f.reason === "not code")).toBe(true);
  });

  test.skipIf(FROZEN_COMMIT_SKIP !== null)("this repo at an earlier commit, named by a ref", () => {
    const files = expectSameChoice("this repo at the frozen commit's parent", frozenRepo(), `${FROZEN_COMMIT}~1`);
    expect(files.size).toBeGreaterThan(0);
  });

  test(".gitattributes overrides: linguist-vendored, -generated, -documentation and -language", () => {
    const dir = repo({
      ".gitattributes": "*.tpl linguist-language=Python\nthird_party/** linguist-vendored\ndist/** -linguist-vendored\ngen/*.go linguist-generated\nCargo.lock -linguist-generated\ndocs/** linguist-documentation\nweird.x linguist-language=nothing-known\nsrc/typed.ts linguist-language=TypeScript\r\n",
      "web/.gitattributes": "*.js linguist-language=TypeScript\n!*.min.js\n*.min.js -linguist-vendored\n",
      "views/page.tpl": "def render_page():\n    return 1\n",
      "third_party/zlib/inflate.py": "def inflate_block():\n    return 2\n",
      "dist/bundle.py": "def bundled_entry():\n    return 3\n",
      "gen/api.go": "package gen\n",
      "Cargo.lock": "# lock\n",
      "docs/tool.py": "def documented():\n    return 4\n",
      "weird.x": "text\n",
      "web/app.js": "export const app = 1;\n",
      "web/app.min.js": "var a=1;\n",
      "src/typed.ts": `const nodes: Array${"<"}TS.Node> = [];\n`,
      "src/strings.ts": `const nodes: Array${"<"}TS.Node> = [];\n`,
      "app/main.py": "def run_app():\n    return 4\n",
    });
    const files = expectSameChoice(".gitattributes overrides", dir);
    expect(files.get("views/page.tpl")).toMatchObject({ languages: ["Python"], module: "python" });
    expect(files.get("third_party/zlib/inflate.py")).toMatchObject({ leftOut: "linguist-vendored", vendored: true });
    expect(files.get("dist/bundle.py")).toMatchObject({ module: "python", vendored: false, leftOut: null });
    expect(files.get("gen/api.go")).toMatchObject({ leftOut: "linguist-generated", generated: true });
    expect(files.get("Cargo.lock")).toMatchObject({ leftOut: null, generated: false });
    // Neither side reads linguist-documentation: a documentation file is chosen as any other.
    expect(files.get("docs/tool.py")).toMatchObject({ module: "python", leftOut: null });
    expect(files.get("web/app.js")).toMatchObject({ languages: ["TypeScript"], module: "typescript" });
    expect(files.get("web/app.min.js")).toMatchObject({ leftOut: null, vendored: false });
    expect(files.get("src/typed.ts")?.module).toBe("typescript");
    expect(files.get("src/strings.ts")).toMatchObject({ languages: ["TypeScript"], module: "typescript", reason: null });
  });

  test("names with no extension, shebangs, links and submodules", () => {
    const sub = repo({ "lib.rs": "pub fn f() {}\n" });
    const dir = repo({
      Makefile: "all:\n\techo hi\n",
      Dockerfile: "FROM scratch\n",
      "bin/deploy": "#!/usr/bin/env bash\necho hi\n",
      "bin/serve": "#!/usr/bin/env -S node --no-warnings\nconsole.log(1)\n",
      "bin/report": "#!/usr/bin/python2\nprint 1\n",
      "bin/tool": "#!/usr/bin/env ruby\nputs 1\n",
      "bin/plain": "no shebang here\n",
      "bin/empty": "",
      "LICENSE": "MIT\n",
      "notes.1": "text\n",
      "src/main.go": "package main\n",
      "link.go": { link: "src/main.go" },
      "dangling": { link: "nowhere" },
      "vendor/sub": { submodule: git(sub, "rev-parse", "HEAD") },
      "lib/facts.ecl": "x\n",
      "pkg/meter.pyi": "def reading() -> int: ...\n",
      "native/gauge.h": "int read(void);\n",
      "ios/Gauge.h": "@interface Gauge : NSObject\n@end\n",
      "db/proc.sql": "CREATE PROCEDURE p AS\nGO\n",
      "db/fn.pgsql": "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE plpgsql;\n",
      "styles/site.scss": "a { b: c }\n",
      "out/app.js.map": "{}\n",
    });
    const files = expectSameChoice("names with no extension, shebangs, links and submodules", dir);
    expect(files.get("Makefile")?.languages).toEqual(["Makefile"]);
    expect(files.get("bin/deploy")?.module).toBe("bash");
    expect(files.get("bin/serve")).toMatchObject({ languages: ["JavaScript", "TypeScript"], module: null, reason: "language not read: one of JavaScript, TypeScript" });
    expect(files.get("bin/report")?.module).toBe("python");
    expect(files.get("bin/tool")?.reason).toBe("language not read: Ruby");
    expect(files.get("bin/plain")?.reason).toBe("no language");
    expect(files.has("link.go")).toBe(false);
    expect(files.has("dangling")).toBe(false);
    expect(files.has("vendor/sub")).toBe(false);
    expect(files.get("lib/facts.ecl")?.reason).toBe("language not read: one of ECL, ECLiPSe");
    expect(files.get("pkg/meter.pyi")?.reason).toBe("declarations only");
    expect(files.get("native/gauge.h")?.module).toBe("c");
    expect(files.get("ios/Gauge.h")?.languages).toEqual(["Objective-C"]);
    expect(files.get("db/proc.sql")).toMatchObject({ languages: ["TSQL"], module: "sql" });
    expect(files.get("out/app.js.map")?.leftOut).toBe("source maps");
  });

  test("non-ASCII, spaced and odd paths, malformed UTF-8 and files too large to parse", () => {
    const big = `#!/usr/bin/env python3\n${"x = 1\n".repeat(200_000)}`;
    const dir = repo({
      "src/héllo wörld.py": "def grüß():\n    return 1\n",
      "docs/日本語/読む.md": "# 見出し\n",
      "a b/c d.rs": "fn main() {}\n",
      "emoji/🚀.ts": "export const x = 1;\n",
      "quote\"d/tab\there.js": "1;\n",
      "bytes/latin1.c": Buffer.from([0x69, 0x6e, 0x74, 0x20, 0xe9, 0x3b, 0x0a]),
      "bytes/latin1": Buffer.concat([Buffer.from("#!/bin/sh\necho "), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]),
      "big/script": big,
      "big/table.py": `T = [\n${"  1,\n".repeat(250_000)}]\n`,
      "big/head.h": `@interface Gauge : NSObject\n@end\n${"// pad\n".repeat(200_000)}`,
    });
    const files = expectSameChoice("non-ASCII, spaced and odd paths, malformed UTF-8 and large files", dir);
    expect(files.get("src/héllo wörld.py")?.module).toBe("python");
    expect(files.get("a b/c d.rs")?.module).toBe("rust");
    expect(files.get("emoji/🚀.ts")?.module).toBe("typescript");
    expect(files.get("quote\"d/tab\there.js")?.module).toBe("javascript");
    expect(files.get("big/script")).toMatchObject({ module: "python", reason: "larger than 1000000 bytes; not parsed" });
    expect(files.get("big/table.py")?.reason).toBe("larger than 1000000 bytes; not parsed");
    expect(files.get("big/head.h")?.languages).toEqual(["Objective-C"]);
  });

  test("an empty repo has no files, and a ref that names no commit is refused alike", () => {
    const empty = repo(null);
    expect(expectSameChoice("an empty repo", empty).size).toBe(0);
    expect(nativeFileChoice(empty).commit).toBeNull();
    const refusal = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error("not refused");
    };
    for (const [dir, ref] of [
      [empty, "main"],
      [ROOT, "no-such-ref-anywhere"],
      [ROOT, "0000000000000000000000000000000000000000"],
    ] as const) {
      const said = refusal(() => nativeFileChoice(dir, ref)).replaceAll(dir, "<repo>");
      frozen.expect(`the refusal of ref ${ref} in ${dir === ROOT ? "this repo" : "an empty repo"}`, said);
      expect(said).toBe(`${ref} names no commit in <repo>`);
    }
  });
});

describe("the Linguist unit tests' cases", () => {
  const literals = LINGUIST_CASES.literals;
  const paths = literals.filter((s) => /^[^\s"]+$/.test(s) && /[./]/.test(s) && !s.startsWith("#") && s.length < 120);
  const texts = ["", ...literals];

  test("each path with each text, and by its name alone", () => {
    for (const known of ["ios/Gauge.h", "lib/facts.ecl", "build/Makefile", "src\\win\\main.rs", "pkg/meter.pyi", "ops/deploy"]) {
      expect(paths).toContain(known);
    }
    const files: [string, string | null][] = paths.flatMap((p) => [[p, null] as [string, string | null], ...texts.map((t): [string, string | null] => [p, t])]);
    const answer = JSON.parse(native().fileLanguages(files, []));
    frozen.expect("the Linguist unit tests' paths with each text: languages", answer);
  });

  test(".gitattributes files: their attributes and the languages they name", () => {
    const sets: [string, string][][] = [
      [
        [".gitattributes", "*.tpl linguist-language=Python\nthird_party/** linguist-vendored\n"],
        ["web/.gitattributes", "*.js linguist-language=TypeScript\n"],
      ],
      [
        [".gitattributes", "*.inc linguist-language=C\n*.inc linguist-language=Perl\n"],
        ["sub/.gitattributes", "*.inc linguist-language=Python\n"],
      ],
      [[".gitattributes", "*.tpl linguist-language=Python\nthird_party/** linguist-vendored\ndist/** -linguist-vendored\n"]],
      [[".gitattributes", "src/typed.ts linguist-language=TypeScript\n"]],
      [
        [
          ".gitattributes",
          "# comment\n[attr]binary -diff\n!neg linguist-vendored\n*.x linguist-vendored=false linguist-generated !linguist-language\n**/deep/** linguist-generated=true\n/rooted.c linguist-language=c++\nsp\\ ace linguist-vendored\n[abc].md linguist-documentation\na?b linguist-language=objective-c\nfolder/ linguist-vendored\n*.y linguist-language\n*.y -linguist-language\n*.y linguist-language=Rust\n",
        ],
        ["a/b/.gitattributes", "*.x !linguist-vendored\nlocal.c linguist-vendored\n"],
      ],
    ];
    const paths = [
      "views/page.tpl", "third_party/zlib/inflate.py", "web/app.js", "web/sub/app.js", "a.inc", "sub/a.inc", "sub/deeper/a.inc", "dist/bundle.py",
      "src/typed.ts", "src/strings.ts", "neg", "q.x", "a/b/q.x", "x/deep/y.c", "deep/z.c", "rooted.c", "a/rooted.c", "sp ace", "a.md", "c.md",
      "axb", "a/b/local.c", "local.c", "folder/a.c", "t.y", "a/b/c/t.y",
    ];
    sets.forEach((set, i) => {
      frozen.expect(`.gitattributes set ${i}: attributes`, JSON.parse(native().linguistAttributes(set, paths)));
      const files = paths.map((p): [string, string | null] => [p, "int main(void) { return 0; }\n"]);
      frozen.expect(`.gitattributes set ${i}: languages`, JSON.parse(native().fileLanguages(files, set)));
    });
  });
});

describe("what the choice rests on", () => {
  test("Linguist's language list, read from the same data files", () => {
    const answer = JSON.parse(native().linguistLanguages()) as unknown[];
    expect(answer.length).toBeGreaterThan(500);
    frozen.expect("Linguist's language list", answer);
  });

  test("the language modules, by the fields that choose their files", () => {
    const answer = JSON.parse(native().languageModules()) as { dialects?: unknown }[];
    expect(answer.some((m) => m.dialects !== undefined)).toBe(true);
    frozen.expect("the language modules", answer);
  });

  test("a data file that cannot be read is refused in the same words, past the YAML parser's own", () => {
    const cases: [string, string, string][] = [
      ["Gauge: [", "disambiguations: []\n", "{}\n"],
      ["", "disambiguations: []\n", "{}\n"],
      ["Gauge:\n  extensions: ['.g']\n", "disambiguations: []\n", "{}\n"],
      ["Gauge:\n  type: data\n", "{}\n", "{}\n"],
      ["Gauge:\n  type: data\n", "disambiguations:\n- extensions: ['.g']\n  rules:\n  - language: Gauge\n    named_pattern: nope\n", "{}\n"],
    ];
    cases.forEach(([languages, heuristics, generic], i) => {
      const expected = frozen.value<string>(`the TypeScript's refusal of data files case ${i}`);
      expect(expected).toContain("could not be read");
      // Each YAML parser words its own syntax errors; what code-graph says of the file is the same.
      const said = expected.startsWith("Linguist's languages.yml could not be read: YAML Parse error") ? "Linguist's languages.yml could not be read: " : expected;
      expect(() => native().detectWith(languages, heuristics, generic, "a.g", [""])).toThrow(said);
    });
  });
});

/** Texts that make the patterns match: each pattern's own words and the Linguist unit tests' texts. */
function probeTexts(patterns: string[]): string[] {
  const texts = new Set<string>(["", "\n", " ", "x", "\r\n", " ", "é", "😀"]);
  for (const p of patterns) {
    const words = p.replace(/\\[sbBAzZ]|[\\^$|?*+()[\]{}]/g, " ");
    texts.add(words);
    texts.add(words.replace(/\s+/g, " ").trim());
    texts.add(`x\n${words.replace(/ +/g, "")}\n`);
  }
  for (const literal of LINGUIST_CASES.literals) texts.add(literal);
  return [...texts];
}

/** A pattern's answers over the probe texts: how many name Alpha alone, how many both, and their digest. */
function summaryOf(answers: string[][]): { alpha: number; both: number; sha256: string } {
  return {
    alpha: answers.filter((l) => l.length === 1 && l[0] === "Alpha").length,
    both: answers.filter((l) => l.length === 2).length,
    sha256: createHash("sha256").update(JSON.stringify(answers)).digest("hex").slice(0, 16),
  };
}

describe("every heuristic pattern answers as JavaScript evaluates it", () => {
  test("each pattern, matched against each probe text, through a disambiguation of its own", () => {
    const patterns = LINGUIST_CASES.patterns;
    expect(patterns.length).toBeGreaterThan(300);
    const texts = probeTexts(patterns);
    const languages = 'Alpha:\n  type: programming\n  extensions: [".zq"]\nBeta:\n  type: programming\n  extensions: [".zq"]\n';
    const generic = "extensions: []\n";
    let matched = 0;
    let refused = 0;
    for (const pattern of patterns) {
      const heuristics = `disambiguations:\n- extensions: ['.zq']\n  rules:\n  - language: Alpha\n    pattern: ${JSON.stringify(pattern)}\n  - language: Beta\n`;
      const answer = JSON.parse(native().detectWith(languages, heuristics, generic, "probe.zq", texts)) as string[][];
      // Each pattern's answers are frozen as a count and a digest, to keep the file small.
      frozen.expect(`heuristic pattern ${JSON.stringify(pattern)}`, summaryOf(answer));
      const expected = answer;
      if (expected.some((l) => l.length === 1 && l[0] === "Alpha")) matched++;
      if (expected[0]!.length === 2) refused++;
    }
    // The probe reaches both sides of most patterns, and the patterns JavaScript cannot run as Ruby does.
    expect(matched).toBeGreaterThan(patterns.length / 2);
    expect(refused).toBeGreaterThan(0);
  });
});
