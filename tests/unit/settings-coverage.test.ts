// The coverage test of each settings format (trustmybot/tmb#155): the keys the graph finds in a
// fixture with the awkward cases, one to one by name, against a second parser written apart from
// code-graph's: Bun's own `.env` loader, run in a child process in an empty environment, and Python's
// configparser. Where the second parser and the graph's rule part, the cases are left out of the
// fixtures and pinned in settings-keys.test.ts: for `.env`, the bash grammar decides what a key is.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractFile } from "../../src/extract.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";
import { settingName } from "../../src/languages/settings/keys.ts";
import { loadParsers, type Parsers } from "../../src/loader.ts";

setDefaultTimeout(30_000);

let parsers: Parsers;
let dir: string;
beforeAll(async () => {
  parsers = await loadParsers(["dotenv", "json", "yaml", "toml"]);
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-settings-coverage-")));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** The names and lines of a file's setting nodes, by the graph. */
function graphKeys(file: string, lang: string, text: string): { names: string[]; lines: Map<string, number> } {
  const keys = extractFile(parsers, file, lang, text).symbols.filter((s) => s.kind === NODE_LABELS.setting);
  return { names: keys.map((s) => s.qualified_name).sort(), lines: new Map(keys.map((s) => [s.qualified_name, s.start_line])) };
}

function written(name: string, text: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
}

describe(".env against Bun's own loader", () => {
  const ENV = lines(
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
  );

  /** The names Bun's loader sets from the file, in an environment holding nothing else. */
  function bunKeys(file: string): string[] {
    const run = spawnSync(process.execPath, ["--no-env-file", `--env-file=${file}`, "-e", "console.log(JSON.stringify(Object.keys(process.env)))"], {
      env: {},
      encoding: "utf8",
    });
    if (run.status !== 0) throw new Error(`bun's loader failed: ${run.stderr}`);
    return (JSON.parse(run.stdout) as string[]).map((key) => settingName([key])).sort();
  }

  test("every key Bun's loader sets is one node, one to one by name", () => {
    const file = written(".env", ENV);
    const graph = graphKeys(".env", "dotenv", ENV);
    const reference = bunKeys(file);
    expect(reference.length).toBe(16);
    expect(graph.names).toEqual(reference);
  });

  test("each key is at the line it is first written on", () => {
    const { lines: at } = graphKeys(".env", "dotenv", ENV);
    expect(Object.fromEntries(["HARBOUR", "FERRY_LINE", "MULTI", "EXPANDED", "INDENTED", "BACKTICK", "UNICODE"].map((k) => [k, at.get(k)]))).toEqual({
      HARBOUR: 2,
      FERRY_LINE: 3,
      MULTI: 8,
      EXPANDED: 10,
      INDENTED: 12,
      BACKTICK: 16,
      UNICODE: 20,
    });
  });
});

const hasPython = spawnSync("python3", ["-I", "-c", "pass"]).status === 0;

describe("INI against Python's configparser", () => {
  if (!hasPython) {
    console.warn("skipped: INI coverage against configparser: no python3 on PATH");
    test.skip("INI coverage against configparser (skipped: no python3 on PATH)", () => {});
    return;
  }

  const INI = lines(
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
  );

  // configparser keeps a key's case when told to, merges a section written twice when not strict, and
  // reads a key before any section under a head the script adds, whose own name it leaves out.
  const SCRIPT = [
    "import configparser, json, sys",
    "TOP = 'code-graph: keys before any section'",
    "parser = configparser.RawConfigParser(strict=False)",
    "parser.optionxform = str",
    "with open(sys.argv[1], encoding='utf-8') as f:",
    "    parser.read_string('[' + TOP + ']\\n' + f.read())",
    "paths = []",
    "for section in parser.sections():",
    "    if section != TOP:",
    "        paths.append([section])",
    "    for key in parser.options(section):",
    "        paths.append([key] if section == TOP else [section, key])",
    "print(json.dumps(paths))",
  ].join("\n");

  function configparserKeys(file: string): string[] {
    const run = spawnSync("python3", ["-I", "-c", SCRIPT, file], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`configparser failed: ${run.stderr}`);
    return (JSON.parse(run.stdout) as string[][]).map(settingName).sort();
  }

  test("every section and key configparser reads is one node, one to one by name", () => {
    const file = written("dock.ini", INI);
    const graph = graphKeys("dock.ini", "ini", INI);
    const reference = configparserKeys(file);
    expect(reference.length).toBe(15);
    expect(graph.names).toEqual(reference);
  });

  test("each key is at the line it is first written on", () => {
    const { lines: at } = graphKeys("dock.ini", "ini", INI);
    expect(Object.fromEntries(["top_level", "harbour", "harbour.berth", "harbour.tide", '"server.http"', '"server.http".port', 'harbour."log.level"'].map((k) => [k, at.get(k)]))).toEqual({
      top_level: 2,
      harbour: 3,
      "harbour.berth": 4,
      "harbour.tide": 23,
      '"server.http"': 19,
      '"server.http".port': 20,
      'harbour."log.level"': 17,
    });
  });
});

// JSON, YAML and TOML against Bun's own readers, which report no lines: each value the reader gives
// is walked by the graph's list rule, a key of an object is a key and an array is one key with
// nothing in it a key, and the lines are pinned apart. Where a reader and the graph's rule part, the
// cases are pinned in settings-keys.test.ts: a YAML merge key, an alias, a key that is no plain text.

/** The names of every key of a reader's result, by the list rule: an object's keys are keys, an array holds none. */
function walkedNames(value: unknown, above: readonly string[] = []): string[] {
  if (Object.prototype.toString.call(value) !== "[object Object]") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => {
    const path = [...above, key];
    return [settingName(path), ...walkedNames(inner, path)];
  });
}

const sortedNames = (value: unknown): string[] => walkedNames(value).sort();

describe("JSON against Bun's JSON.parse", () => {
  const JSON_TEXT = lines(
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
  );

  test("every key JSON.parse reads is one node, one to one by name", () => {
    const graph = graphKeys("harbour.json", "json", JSON_TEXT);
    const reference = sortedNames(JSON.parse(JSON_TEXT));
    expect(reference.length).toBe(18);
    expect(graph.names).toEqual(reference);
  });

  test("each key is at the line it is first written on", () => {
    const { lines: at } = graphKeys("harbour.json", "json", JSON_TEXT);
    expect(Object.fromEntries(["name", "server", "server.port", "server.http.retry.count", "server.hosts", '"log.level"', "nested.\"a.b\".c"].map((k) => [k, at.get(k)]))).toEqual({
      name: 2,
      server: 3,
      "server.port": 4,
      "server.http.retry.count": 5,
      "server.hosts": 6,
      '"log.level"': 8,
      'nested."a.b".c': 16,
    });
  });
});

describe("JSON with Comments against Bun's JSONC reader", () => {
  const JSONC = lines(
    "// Compiler settings, with a key commented out: \"oldTarget\": \"es5\"",
    "{",
    '  "compilerOptions": {',
    "    /* the target */",
    '    "target": "es2022",',
    '    "paths": { "@/*": ["src/*"] }, // a trailing note',
    '    "strict": true,',
    "  },",
    '  "include": ["src"],',
    "}",
  );

  test("every key Bun's JSONC reader reads is one node, one to one by name, a trailing comma kept as the grammar's error", () => {
    const graph = graphKeys("tsconfig.json", "json", JSONC);
    const reference = sortedNames(Bun.JSONC.parse(JSONC));
    expect(reference.length).toBe(6);
    expect(graph.names).toEqual(reference);
  });

  test("each key is at the line it is first written on", () => {
    const { lines: at } = graphKeys("tsconfig.json", "json", JSONC);
    expect(Object.fromEntries(["compilerOptions", "compilerOptions.target", "compilerOptions.paths.@/*", "include"].map((k) => [k, at.get(k)]))).toEqual({
      compilerOptions: 3,
      "compilerOptions.target": 5,
      "compilerOptions.paths.@/*": 6,
      include: 9,
    });
  });
});

describe("YAML against Bun's YAML reader", () => {
  const YAML_TEXT = lines(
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
  );

  /** Every key of each document Bun's reader reads; a file of several documents reads as the list of them. */
  const bunNames = (text: string): string[] => (Bun.YAML.parse(text) as unknown[]).flatMap((document) => walkedNames(document)).sort();

  test("every key Bun's reader reads, in each document, is one node, one to one by name", () => {
    const graph = graphKeys("harbour.yaml", "yaml", YAML_TEXT);
    const reference = bunNames(YAML_TEXT);
    expect(reference.length).toBe(29);
    expect(graph.names).toEqual(reference);
  });

  test("each key is at the line it is first written on", () => {
    const { lines: at } = graphKeys("harbour.yaml", "yaml", YAML_TEXT);
    expect(
      Object.fromEntries(["name", "server.port", "server.http.retry.count", "server.hosts", "it's", "anchored.inner", "explicit", "flow.lone", "second_document", "second_document.key"].map((k) => [k, at.get(k)])),
    ).toEqual({
      name: 2,
      "server.port": 4,
      "server.http.retry.count": 5,
      "server.hosts": 6,
      "it's": 12,
      "anchored.inner": 17,
      explicit: 20,
      "flow.lone": 22,
      second_document: 33,
      "second_document.key": 34,
    });
  });
});

describe("TOML against Bun's TOML reader", () => {
  const TOML_TEXT = lines(
    "# Harbour settings, with a key commented out: old_berth = \"retired\"",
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
    "address.city = \"north\"",
    "",
    "[a.b.c]",
    "d = 1",
    "",
    '[ "dock.one" . \'crane\' ]',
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
  );

  test("every key Bun's reader reads is one node, one to one by name", () => {
    const graph = graphKeys("harbour.toml", "toml", TOML_TEXT);
    const reference = sortedNames(Bun.TOML.parse(TOML_TEXT));
    expect(reference.length).toBe(29);
    expect(graph.names).toEqual(reference);
  });

  test("each key is at the line it is first written on", () => {
    const { lines: at } = graphKeys("harbour.toml", "toml", TOML_TEXT);
    expect(
      Object.fromEntries(["name", "server", "server.http.retry.count", "list", "owner.address.city", "a", "a.b.c.d", "a.e", '"dock.one".crane.height', "fruit"].map((k) => [k, at.get(k)])),
    ).toEqual({
      name: 2,
      server: 3,
      "server.http.retry.count": 4,
      list: 14,
      "owner.address.city": 18,
      a: 20,
      "a.b.c.d": 21,
      "a.e": 39,
      '"dock.one".crane.height': 24,
      fruit: 26,
    });
  });
});
