// The parity of the Rust build's settings formats with the TypeScript modules (docs/RUST_MIGRATION.md,
// "Step 2: the build, by name"): for each format, the extraction `extractSettingsNative` gives a file
// equals the one `extractFile` gives the same file, in value and in JSON text, on the cases of
// settings-keys.test.ts, settings-reads.test.ts and settings-coverage.test.ts and on every settings
// file of this repo.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { extractFile, languageOf } from "../../../src/extract.ts";
import { type Extraction, NODE_LABELS } from "../../../src/languages/contract.ts";
import { GitAttributes } from "../../../src/linguist/index.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { extractSettingsNative } from "../../../src/native/index.ts";
import { ensureNativeAddon, expectSameAnswer } from "./parity.ts";

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const FORMATS = ["dotenv", "ini", "json", "toml", "yaml"];
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["dotenv", "json", "yaml", "toml"]);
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

/** Asserts the Rust extraction of the file equals the TypeScript one, and returns the names of its setting nodes. */
function expectParity(language: string, file: string, text: string): string[] {
  const extraction = expectSameAnswer(extractSettingsNative(language, file, text), typeScriptExtraction(language, file, text));
  return extraction.symbols.filter((s) => s.kind === NODE_LABELS.setting).map((s) => s.qualified_name);
}

type Case = { name: string; file: string; text: string; keys: string[] };

const CASES: Record<string, Case[]> = {
  dotenv: [
    {
      name: "names assigned at the top, `export` lines and a key written twice",
      file: "deploy/.env",
      text: lines("# Ferry settings", "HARBOUR=north", "export FERRY_LINE=blue", "EMPTY_SLOT=", 'QUOTED="two words"', "  INDENTED=yes", "HARBOUR=again"),
      keys: ["HARBOUR", "FERRY_LINE", "EMPTY_SLOT", "QUOTED", "INDENTED"],
    },
    {
      name: "lines bash does not read as an assignment",
      file: ".env",
      text: lines("SPACED = no", "DOTTED.KEY=no", "COLON: no", "PREFIX=no command", "if true; then INSIDE=no; fi", "export ONLY_NAME", "# OLD=no", "KEPT=yes"),
      keys: ["KEPT"],
    },
    {
      name: "lines of several assignments",
      file: ".env",
      text: lines("export PAIR_C=3 PAIR_D=4", "PAIR_A=1 PAIR_B=2", "NEXT=5"),
      keys: ["PAIR_C", "PAIR_D", "PAIR_A", "PAIR_B", "NEXT"],
    },
    {
      name: "the coverage fixture: quotes, expansions, CRLF and non-ASCII",
      file: ".env",
      text: lines(
        "# Ferry settings, with a key commented out: OLD_HARBOUR=retired",
        "HARBOUR=north",
        "export FERRY_LINE=blue",
        "EMPTY_SLOT=",
        'EMPTY_QUOTED=""',
        'QUOTED="two words # not a comment"',
        "SINGLE='single quoted'",
        'MULTI="first line',
        'second line"',
        "EXPANDED=${HARBOUR}/tail",
        "INLINE=kept # a trailing note",
        "  INDENTED=yes",
        "lower_case=small",
        "1LEADING_DIGIT=digit",
        "EQUALS_IN=left=right",
        "BACKTICK=`not run`",
        "# COMMENTED_OUT=gone",
        "HARBOUR=second write",
        "WINDOWS=crlf\r",
        "UNICODE=été",
      ),
      keys: ["HARBOUR", "FERRY_LINE", "MULTI", "EXPANDED", "BACKTICK", "WINDOWS", "UNICODE"],
    },
    { name: "an empty file", file: ".env", text: "", keys: [] },
    { name: "a broken file", file: ".env", text: lines("A=1", "fi", "B=2 )"), keys: ["A", "B"] },
  ],
  ini: [
    {
      name: "sections, keys under them and a key at the top",
      file: "dock.ini",
      text: lines("top = 1", "[harbour]", "berth = east", "crane: tall", "[server.http]", "port = 80", "log.level = info", "[harbour]", "berth = west", "tide = high"),
      keys: ["top", "harbour", '"server.http"', "harbour.berth", "harbour.crane", '"server.http".port', '"server.http"."log.level"', "harbour.tide"],
    },
    {
      name: "heads that do not close or name nothing",
      file: "x.cfg",
      text: lines("[open", "lost = 1", "[]", "gone = 2", "[kept]", "found = 3", "= nameless"),
      keys: ["kept", "kept.found"],
    },
    { name: "indented continuation lines", file: "x.ini", text: lines("[s]", "  first = 1", "a = 1", "  b = 2"), keys: ["s", "s.a"] },
    {
      name: "the coverage fixture: comments, `=` and `:`, blank lines and non-ASCII",
      file: "dock.ini",
      text: lines(
        "; Dock settings, with a key commented out: old_berth = retired",
        "top_level = at the top",
        "[harbour]",
        "berth = east",
        "crane: tall",
        "gate = a:b",
        "lock: a=b",
        "note = first",
        "  continued = not a key",
        "",
        "  after_blank = not a key either",
        "# a comment",
        "  ; an indented comment",
        "my key = spaced",
        "empty =",
        "unicode_é = yes",
        "log.level = dotted",
        "Mixed_Case = kept",
        "[server.http] ; a trailing comment",
        "port = 8080",
        "[harbour]",
        "berth = west",
        "tide = high",
      ),
      keys: ["top_level", "harbour.gate", "harbour.lock", "harbour.my key", "harbour.unicode_é", 'harbour."log.level"', '"server.http".port'],
    },
    // The byte order mark is white space to JavaScript's trim, so the head after it reads as an indented line.
    { name: "CRLF lines and a byte order mark", file: "x.ini", text: "\uFEFF[s]\r\nk = v\r\n\u00A0j = w\r", keys: ["k"] },
    { name: "an empty file", file: "x.ini", text: "", keys: [] },
  ],
  json: [
    { name: "nested objects", file: "app.json", text: lines("{", '  "server": {', '    "port": 1', "  },", '  "name": "x"', "}"), keys: ["server", "name", "server.port"] },
    {
      name: "arrays, whose insides are no keys",
      file: "app.json",
      text: lines("{", '  "hosts": [{ "inside": 1 }, [{ "deeper": 2 }], "plain"],', '  "after": 3', "}"),
      keys: ["hosts", "after"],
    },
    { name: "a top that is a list", file: "list.json", text: lines('[{ "a": 1 }]'), keys: [] },
    { name: "a top that is a string", file: "one.json", text: lines('"text"'), keys: [] },
    { name: "an empty file", file: "empty.json", text: "", keys: [] },
    {
      name: "comments and a syntax error",
      file: "settings.jsonc",
      text: lines("// top note", "{", '  /* "hidden": 1 */', '  "kept": 1,', '  "broken": ,', '  "after": { "inner": 2, },', "}"),
      keys: ["kept", "broken", "after", "after.inner"],
    },
    { name: "a file cut short", file: "cut.json", text: '{ "open": { "a": ', keys: [] },
    {
      name: "the coverage fixture: quoted and dotted keys, escapes, an empty key and a key written twice",
      file: "harbour.json",
      text: lines(
        "{",
        '  "name": "harbour",',
        '  "server": {',
        '    "port": 8080,',
        '    "http": { "timeout": 30, "retry": { "count": 3 } },',
        '    "hosts": ["north", { "inside": "not a key" }, [{ "deeper": 1 }]]',
        "  },",
        '  "log.level": "info",',
        '  "quoted \\"key\\"": true,',
        '  "tab\\tand\\u00e9": null,',
        '  "": "empty key",',
        '  "empty": {},',
        '  "list": [],',
        '  "unicode_é": 1,',
        '  "name": "second write",',
        '  "nested": { "a.b": { "c": false } }',
        "}",
      ),
      keys: ["server.http.retry.count", '"log.level"', '"quoted \\"key\\""', "tab\tandé", '""', "unicode_é", 'nested."a.b".c'],
    },
    {
      name: "the JSONC fixture: a trailing comma and a path-like key",
      file: "tsconfig.json",
      text: lines(
        '// Compiler settings, with a key commented out: "oldTarget": "es5"',
        "{",
        '  "compilerOptions": {',
        "    /* the target */",
        '    "target": "es2022",',
        '    "paths": { "@/*": ["src/*"] }, // a trailing note',
        '    "strict": true,',
        "  },",
        '  "include": ["src"],',
        "}",
      ),
      keys: ["compilerOptions", "compilerOptions.target", "compilerOptions.paths.@/*", "include"],
    },
    {
      name: "the settings-reads fixture",
      file: "config/app.json",
      text: lines("{", '  "version": "1.0.0",', '  "server": { "host": "h", "port": 1 },', '  "files": ["a"]', "}"),
      keys: ["version", "server", "files", "server.host", "server.port"],
    },
  ],
  yaml: [
    {
      name: "sequences, whose insides are no keys",
      file: "ci.yml",
      text: lines("steps:", "  - name: build", "    run: make", "  - [a, {b: 1}]", "flow: [{c: 2}]", "after: 1"),
      keys: ["steps", "flow", "after"],
    },
    {
      name: "anchors, aliases and merge keys",
      file: "x.yaml",
      text: lines("base: &base", "  shared: 1", "child:", "  <<: *base", "  own: 2", "copy: *base", "list: &l [1]", "again: *l"),
      keys: ["base", "child", "copy", "list", "again", "base.shared", "child.own"],
    },
    {
      name: "scalar keys as written, quoted, tagged and anchored, and keys that are no scalar",
      file: "x.yaml",
      text: lines("1.0: a", "~: b", "0x10: c", "'single': d", '"double": e', "[1, 2]: f", "? {k: v}", ": g", "&anchor key: h", "*anchor : i", "!!str tagged: j", '"<<": k'),
      keys: ['"1.0"', "~", "0x10", "single", "double", "key", "tagged", "<<"],
    },
    {
      name: "several documents, some whose top is not a mapping",
      file: "x.yaml",
      text: lines("first: 1", "---", "- not: a key", "---", "plain text", "---", "second: 2"),
      keys: ["first", "second"],
    },
    { name: "a syntax error", file: "x.yaml", text: lines("good: 1", "bad: [unclosed", "also: 2"), keys: ["good"] },
    { name: "a broken flow mapping", file: "x.yaml", text: lines("a: {b: [", "  - : :"), keys: [] },
    { name: "an empty file", file: "x.yaml", text: "", keys: [] },
    {
      name: "the coverage fixture: flow mappings, explicit keys, block scalars and escapes",
      file: "harbour.yaml",
      text: lines(
        "# Harbour settings, with a key commented out: old_berth: retired",
        "name: harbour",
        "server:",
        "  port: 8080",
        "  http: {timeout: 30, retry: {count: 3}}",
        "  hosts:",
        "    - north",
        "    - inside: not a key",
        "      also: not a key",
        "    - [deeper, {x: 1}]",
        '"quoted key": 1',
        "'it''s': 2",
        '"tab\\tkey": 3',
        "plain key with spaces: 4",
        "unicode_é: 5",
        "anchored: &shared",
        "  inner: 6",
        "tagged: !!map",
        "  tagged_inner: 7",
        "? explicit",
        ": 8",
        "flow: {lone, pair: 9}",
        "empty_value:",
        "empty_map: {}",
        "block: |",
        "  not: a key",
        "folded: >",
        "  neither: this",
        "name: second write",
        "1: numeric",
        "true: boolean",
        "---",
        "second_document:",
        "  key: 10",
      ),
      keys: ["server.http.retry.count", "it's", "tab\tkey", "anchored.inner", "tagged.tagged_inner", "explicit", "flow.lone", "flow.pair", "second_document.key"],
    },
  ],
  toml: [
    { name: "dotted keys and table heads", file: "x.toml", text: lines("a.b = 1", "[c.d]", "e = 2"), keys: ["a", "c", "a.b", "c.d", "c.d.e"] },
    {
      name: "arrays and arrays of tables, a table extending an element included",
      file: "x.toml",
      text: lines("ports = [1, { inner = 2 }]", "[[fruit]]", "name = 'apple'", "[fruit.physical]", "color = 'red'", "[[fruit.variety]]", "kind = 'x'", "[[fruit]]", "name = 'pear'", "[after]", "k = 1"),
      keys: ["ports", "fruit", "after", "after.k"],
    },
    { name: "inline tables", file: "x.toml", text: lines("point = { x = 1, y.z = 2 }"), keys: ["point", "point.x", "point.y", "point.y.z"] },
    { name: "a syntax error", file: "x.toml", text: lines("good = 1", "[broken", "bad = ", "[later]", "kept = 2"), keys: ["good"] },
    { name: "a file of nothing but errors", file: "x.toml", text: "= = [[ ]] {", keys: [] },
    { name: "an empty file", file: "x.toml", text: "", keys: [] },
    {
      name: "the coverage fixture: quoted, literal and dashed keys, multi-line strings and quoted table heads",
      file: "harbour.toml",
      text: lines(
        '# Harbour settings, with a key commented out: old_berth = "retired"',
        'name = "harbour"',
        "server.port = 8080",
        'server.http = { timeout = 30, retry = { count = 3 }, hosts = ["a", { inside = 1 }] }',
        '"quoted.key" = 1',
        '"tab\\tkey" = 2',
        "'literal key' = 3",
        "1234 = 4",
        "dashed-key = 5",
        "launched = 1979-05-27T07:32:00Z",
        'multi = """',
        "not = a key",
        '"""',
        "list = [1, 2, [3]]",
        "",
        "[owner]",
        'name = "port authority"',
        'address.city = "north"',
        "",
        "[a.b.c]",
        "d = 1",
        "",
        "[ \"dock.one\" . 'crane' ]",
        "height = 30",
        "",
        "[[fruit]]",
        'name = "apple"',
        "",
        "[fruit.physical]",
        'color = "red"',
        "",
        "[[fruit.variety]]",
        'name = "red delicious"',
        "",
        "[[fruit]]",
        'name = "banana"',
        "",
        "[a]",
        "e = 2",
      ),
      keys: ["server.http.retry.count", '"quoted.key"', "tab\tkey", "literal key", "dashed-key", "owner.address.city", "a.b.c.d", "a.e", '"dock.one".crane.height', "fruit"],
    },
  ],
};

for (const format of FORMATS) {
  describe(`${format}: extractSettingsNative equals extractFile`, () => {
    for (const c of CASES[format]!) {
      test(c.name, () => {
        const keys = expectParity(format, c.file, c.text);
        if (c.keys.length === 0) expect(keys).toEqual([]);
        else expect(keys).toEqual(expect.arrayContaining(c.keys));
      });
    }
  });
}

describe("every settings file of this repo", () => {
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\0").filter((f) => f !== "");
  const attributes = new GitAttributes(new Map([[".gitattributes", readFileSync(path.join(ROOT, ".gitattributes"), "utf8")]]));
  const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");
  const settingsFiles = tracked.flatMap((file) => {
    const language = languageOf(file, () => read(file), attributes.of(file));
    return language !== null && FORMATS.includes(language) ? [{ file, language }] : [];
  });

  test("holds a file of each format but dotenv and ini, which the repo has none of", () => {
    expect(settingsFiles.map((f) => f.file)).toEqual(expect.arrayContaining(["package.json", "tsconfig.json", ".github/workflows/ci.yml", "rust/Cargo.toml"]));
  });

  test("each one's Rust extraction equals its TypeScript extraction", () => {
    for (const { file, language } of settingsFiles) {
      const keys = expectParity(language, file, read(file));
      if (file === "package.json") expect(keys).toEqual(expect.arrayContaining(["name", "scripts", "scripts.test:rust"]));
    }
  });
});

test("an unknown format throws naming the formats", () => {
  expect(() => extractSettingsNative("python", "x.py", "")).toThrow("no settings format named python; the formats are dotenv, ini, json, toml, yaml");
});
