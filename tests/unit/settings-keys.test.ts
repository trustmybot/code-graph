// Settings keys as nodes of the code graph (trustmybot/tmb#155; CODE_GRAPH.md, "Settings keys"): each
// key of a `.env` or INI file is one `setting` node, named by its path in the file, with its line and
// the key above it as its parent. No value is ever stored: not in a node, not in the file's summary,
// nowhere in the graph's database file.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { graphDbPath, openGraphDb } from "../../src/database/db.ts";
import { extractFile, leftOutRule } from "../../src/extract.ts";
import { NODE_LABELS } from "../../src/languages/contract.ts";
import { readIni } from "../../src/languages/settings/ini-reader.ts";
import { settingName } from "../../src/languages/settings/keys.ts";
import { loadParsers, type Parsers } from "../../src/loader.ts";
import { GitAttributes } from "../../src/linguist/index.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const LAYER = "base";
const lines = (...l: string[]): string => `${l.join("\n")}\n`;

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["dotenv", "json", "yaml", "toml"]);
});

/** The setting nodes of one file: each one's name, line and the name of its parent ('' for the file). */
function settings(file: string, lang: string, text: string): { name: string; line: number; parent: string }[] {
  const { symbols } = extractFile(parsers, file, lang, text);
  return symbols
    .filter((s) => s.kind === NODE_LABELS.setting)
    .map((s) => ({ name: s.qualified_name, line: s.start_line, parent: s.parent === 0 ? "" : symbols[s.parent!]!.qualified_name }));
}

describe("a key's name", () => {
  test("is its path, parts joined by a dot", () => {
    expect(settingName(["server", "port"])).toBe("server.port");
    expect(settingName(["PORT"])).toBe("PORT");
  });

  test("quotes a part that holds a dot or a quote, so two paths never share a name", () => {
    expect(settingName(["a.b", "c"])).toBe('"a.b".c');
    expect(settingName(["a", "b.c"])).toBe('a."b.c"');
    expect(settingName(["a", "b", "c"])).toBe("a.b.c");
    expect(settingName(['say "hi"'])).toBe('"say \\"hi\\""');
    expect(settingName([""])).toBe('""');
    const paths = [["a.b", "c"], ["a", "b.c"], ["a", "b", "c"], ['"a', "b"], ['"a.b"'], ["a.b.c"]];
    expect(new Set(paths.map(settingName)).size).toBe(paths.length);
  });
});

describe("the INI reader", () => {
  test("gives sections, keys and lines as pytest's iniconfig reads them", () => {
    const ini = readIni(lines("top = 1", "[pytest]", "addopts = -q", "  -x", "; note", "python_files: check_*.py", "[broken", "k = v", "[tool:pytest] # c", "a = b"));
    expect(ini.sections).toEqual([
      { name: "pytest", line: 2 },
      { name: null, line: 7 },
      { name: "tool:pytest", line: 9 },
    ]);
    expect(ini.keys.map((k) => [k.section?.name, k.key, k.value, k.line])).toEqual([
      [undefined, "top", "1", 1],
      ["pytest", "addopts", "-q\n-x", 3],
      ["pytest", "python_files", "check_*.py", 6],
      [null, "k", "v", 8],
      ["tool:pytest", "a", "b", 10],
    ]);
  });
});

describe(".env keys", () => {
  test("each name the file assigns at its top is a key at its line, its parent the file", () => {
    const text = lines("# Ferry settings", "HARBOUR=north", "export FERRY_LINE=blue", "EMPTY_SLOT=", 'QUOTED="two words"', "  INDENTED=yes", "HARBOUR=again");
    expect(settings("deploy/.env", "dotenv", text)).toEqual([
      { name: "HARBOUR", line: 2, parent: "" },
      { name: "FERRY_LINE", line: 3, parent: "" },
      { name: "EMPTY_SLOT", line: 4, parent: "" },
      { name: "QUOTED", line: 5, parent: "" },
      { name: "INDENTED", line: 6, parent: "" },
    ]);
  });

  test("a line bash does not read as an assignment at the file's top is no key", () => {
    const text = lines("SPACED = no", "DOTTED.KEY=no", "COLON: no", "PREFIX=no command", "if true; then INSIDE=no; fi", "export ONLY_NAME", "# OLD=no", "KEPT=yes");
    expect(settings(".env", "dotenv", text).map((s) => s.name)).toEqual(["KEPT"]);
  });

  // Bun's loader reads `PAIR_A` alone, its value "1 PAIR_B=2": the bash grammar decides.
  test("each assignment of a line of several is a key, as bash reads it", () => {
    expect(settings(".env", "dotenv", lines("export PAIR_C=3 PAIR_D=4", "PAIR_A=1 PAIR_B=2", "NEXT=5")).map((s) => s.name)).toEqual(["PAIR_C", "PAIR_D", "PAIR_A", "PAIR_B", "NEXT"]);
  });
});

describe("INI keys", () => {
  test("each section is a key, each key in it `section.key`, a key before any section a key at the top", () => {
    const text = lines("top = 1", "[harbour]", "berth = east", "crane: tall", "[server.http]", "port = 80", "log.level = info", "[harbour]", "berth = west", "tide = high");
    expect(settings("dock.ini", "ini", text)).toEqual([
      { name: "top", line: 1, parent: "" },
      { name: "harbour", line: 2, parent: "" },
      { name: '"server.http"', line: 5, parent: "" },
      { name: "harbour.berth", line: 3, parent: "harbour" },
      { name: "harbour.crane", line: 4, parent: "harbour" },
      { name: '"server.http".port', line: 6, parent: '"server.http"' },
      { name: '"server.http"."log.level"', line: 7, parent: '"server.http"' },
      { name: "harbour.tide", line: 10, parent: "harbour" },
    ]);
  });

  test("a head that does not close, or names nothing, is no section, and the keys under it are none", () => {
    const text = lines("[open", "lost = 1", "[]", "gone = 2", "[kept]", "found = 3", "= nameless");
    expect(settings("x.cfg", "ini", text).map((s) => s.name)).toEqual(["kept", "kept.found"]);
  });

  test("an indented line continues the key above, and is no key of its own", () => {
    const text = lines("[s]", "  first = 1", "a = 1", "  b = 2");
    expect(settings("x.ini", "ini", text).map((s) => s.name)).toEqual(["s", "s.a"]);
  });
});

describe("JSON keys", () => {
  test("each key of an object is a key, its parent the key above it", () => {
    expect(settings("app.json", "json", lines("{", '  "server": {', '    "port": 1', "  },", '  "name": "x"', "}"))).toEqual([
      { name: "server", line: 2, parent: "" },
      { name: "name", line: 5, parent: "" },
      { name: "server.port", line: 3, parent: "server" },
    ]);
  });

  test("an array is one key, and nothing inside it is a key, not an object nor an array in it", () => {
    const text = lines("{", '  "hosts": [{ "inside": 1 }, [{ "deeper": 2 }], "plain"],', '  "after": 3', "}");
    expect(settings("app.json", "json", text).map((s) => s.name)).toEqual(["hosts", "after"]);
  });

  test("a file whose top is not an object gives no keys", () => {
    expect(settings("list.json", "json", lines('[{ "a": 1 }]'))).toEqual([]);
    expect(settings("one.json", "json", lines('"text"'))).toEqual([]);
    expect(settings("empty.json", "json", "")).toEqual([]);
  });

  test("JSON with Comments: a comment is no key, and a syntax error keeps the keys of the parts that parse", () => {
    const text = lines("// top note", "{", '  /* "hidden": 1 */', '  "kept": 1,', '  "broken": ,', '  "after": { "inner": 2, },', "}");
    expect(settings("settings.jsonc", "json", text).map((s) => s.name)).toEqual(["kept", "broken", "after", "after.inner"]);
    expect(() => settings("cut.json", "json", '{ "open": { "a": ')).not.toThrow();
  });
});

describe("YAML keys", () => {
  test("a sequence is one key, and nothing inside it is a key, a sequence of mappings included", () => {
    const text = lines("steps:", "  - name: build", "    run: make", "  - [a, {b: 1}]", "flow: [{c: 2}]", "after: 1");
    expect(settings("ci.yml", "yaml", text).map((s) => s.name)).toEqual(["steps", "flow", "after"]);
  });

  test("a merge key is no key and an alias is not expanded: keys count where they are written", () => {
    const text = lines("base: &base", "  shared: 1", "child:", "  <<: *base", "  own: 2", "copy: *base", "list: &l [1]", "again: *l");
    expect(settings("x.yaml", "yaml", text)).toEqual([
      { name: "base", line: 1, parent: "" },
      { name: "child", line: 3, parent: "" },
      { name: "copy", line: 6, parent: "" },
      { name: "list", line: 7, parent: "" },
      { name: "again", line: 8, parent: "" },
      { name: "base.shared", line: 2, parent: "base" },
      { name: "child.own", line: 5, parent: "child" },
    ]);
  });

  test("a scalar key is named by its text as written, its quotes taken off; a key that is a mapping, a sequence or an alias is skipped", () => {
    const text = lines("1.0: a", "~: b", "0x10: c", "'single': d", '"double": e', "[1, 2]: f", "? {k: v}", ": g", "&anchor key: h", "*anchor : i", "!!str tagged: j", '"<<": k');
    expect(settings("x.yaml", "yaml", text).map((s) => s.name)).toEqual(['"1.0"', "~", "0x10", "single", "double", "key", "tagged", "<<"]);
  });

  test("a file of several documents gives the keys of each; a document whose top is not a mapping gives none", () => {
    const text = lines("first: 1", "---", "- not: a key", "---", "plain text", "---", "second: 2");
    expect(settings("x.yaml", "yaml", text)).toEqual([
      { name: "first", line: 1, parent: "" },
      { name: "second", line: 7, parent: "" },
    ]);
  });

  test("a syntax error keeps the keys of the parts that parse, and never throws", () => {
    expect(settings("x.yaml", "yaml", lines("good: 1", "bad: [unclosed", "also: 2")).map((s) => s.name)).toContain("good");
    expect(() => settings("x.yaml", "yaml", lines("a: {b: [", "  - : :"))).not.toThrow();
  });
});

describe("TOML keys", () => {
  test("a dotted key and a table head each give every key along their path", () => {
    expect(settings("x.toml", "toml", lines("a.b = 1", "[c.d]", "e = 2"))).toEqual([
      { name: "a", line: 1, parent: "" },
      { name: "c", line: 2, parent: "" },
      { name: "a.b", line: 1, parent: "a" },
      { name: "c.d", line: 2, parent: "c" },
      { name: "c.d.e", line: 3, parent: "c.d" },
    ]);
  });

  test("an array and an array of tables are one key each, and nothing inside them is a key, a table extending an element included", () => {
    const text = lines("ports = [1, { inner = 2 }]", "[[fruit]]", "name = 'apple'", "[fruit.physical]", "color = 'red'", "[[fruit.variety]]", "kind = 'x'", "[[fruit]]", "name = 'pear'", "[after]", "k = 1");
    expect(settings("x.toml", "toml", text)).toEqual([
      { name: "ports", line: 1, parent: "" },
      { name: "fruit", line: 2, parent: "" },
      { name: "after", line: 10, parent: "" },
      { name: "after.k", line: 11, parent: "after" },
    ]);
  });

  test("an inline table's keys are keys under the key that holds it", () => {
    expect(settings("x.toml", "toml", lines("point = { x = 1, y.z = 2 }")).map((s) => s.name)).toEqual(["point", "point.x", "point.y", "point.y.z"]);
  });

  test("a syntax error keeps the keys of the parts that parse, and never throws", () => {
    const names = settings("x.toml", "toml", lines("good = 1", "[broken", "bad = ", "[later]", "kept = 2")).map((s) => s.name);
    expect(names).toContain("good");
    expect(() => settings("x.toml", "toml", "= = [[ ]] {")).not.toThrow();
  });
});

describe("settings in the graph", () => {
  let project: string;
  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-settings-")));
    git(project, "init", "-q", "-b", "main");
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  // Every value is a word found nowhere else, so finding it in the database file means it was stored.
  const VALUES = ["quokka-north", "quokka-blue", "quokka-two words", "quokka-commented", "quokka-header", "quokka-berth", "quokka-crane", "quokka-port", "quokka-generated", "quokka-json", "quokka-jsonlist", "quokka-jsonc", "quokka-yaml", "quokka-yamllist", "quokka-anchor", "quokka-toml", "quokka-tomllist", "quokka-tomltable", "quokka-lock"];
  const FILES: Record<string, string> = {
    ".gitignore": RECORD_IGNORE,
    ".gitattributes": "config/made.env linguist-generated\n",
    "config/.env": lines("# OLD_HARBOUR=quokka-header", "HARBOUR=quokka-north", "export FERRY_LINE=quokka-blue", 'QUOTED="quokka-two words"', "# RETIRED=quokka-commented"),
    "config/dock.ini": lines("; berth = quokka-header", "type = quokka-crane", "[harbour]", "berth = quokka-berth", "[server.http]", "port = quokka-port"),
    "config/made.env": lines("MADE=quokka-generated"),
    "config/app.json": lines("{", '  "server": { "host": "quokka-json" },', '  "hosts": ["quokka-jsonlist", { "inner": "quokka-jsonlist" }]', "}"),
    "config/editor.jsonc": lines("// \"old\": \"quokka-header\"", "{", '  "theme": "quokka-jsonc", // quokka-commented', "}"),
    "config/ci.yml": lines("# old: quokka-header", "base: &b", "  image: quokka-yaml", "steps:", "  - run: quokka-yamllist", "job:", "  <<: *b", "  tag: !!str quokka-anchor"),
    "config/tool.toml": lines("# old = 'quokka-header'", "name = 'quokka-toml'", "ports = ['quokka-tomllist']", "[[plugin]]", "id = 'quokka-tomltable'", "[db]", "url = \"quokka-toml\""),
    "pnpm-lock.yaml": lines("lockfileVersion: 'quokka-lock'"),
    "src/use.py": lines("def kind_of(x):", "    return type(x)"),
  };

  async function built(): Promise<Database> {
    const sha = commitFiles(project, FILES);
    const db = openGraphDb(project, null);
    await buildLayer(db, project, sha, LAYER, { force: true });
    return db;
  }

  // A file `.gitattributes` marks generated stays out of the graph, as any file the graph leaves out.
  test("each key is a setting node with an empty signature and doc, and its file's summary is empty", async () => {
    const db = await built();
    const rows = db
      .query("SELECT path, qualified_name, signature, doc, start_line, exported FROM symbols WHERE layer = ? AND kind = 'setting' ORDER BY path, start_line")
      .all(LAYER) as { path: string; qualified_name: string; signature: string; doc: string; start_line: number; exported: number }[];
    expect(rows.map((r) => [r.path, r.qualified_name, r.start_line])).toEqual([
      ["config/.env", "HARBOUR", 2],
      ["config/.env", "FERRY_LINE", 3],
      ["config/.env", "QUOTED", 4],
      ["config/app.json", "server", 2],
      ["config/app.json", "server.host", 2],
      ["config/app.json", "hosts", 3],
      ["config/ci.yml", "base", 2],
      ["config/ci.yml", "base.image", 3],
      ["config/ci.yml", "steps", 4],
      ["config/ci.yml", "job", 6],
      ["config/ci.yml", "job.tag", 8],
      ["config/dock.ini", "type", 2],
      ["config/dock.ini", "harbour", 3],
      ["config/dock.ini", "harbour.berth", 4],
      ["config/dock.ini", '"server.http"', 5],
      ["config/dock.ini", '"server.http".port', 6],
      ["config/editor.jsonc", "theme", 3],
      ["config/tool.toml", "name", 2],
      ["config/tool.toml", "ports", 3],
      ["config/tool.toml", "plugin", 4],
      ["config/tool.toml", "db", 6],
      ["config/tool.toml", "db.url", 7],
    ]);
    expect(rows.every((r) => r.signature === "" && r.doc === "" && r.exported === 0)).toBe(true);
    const files = db.query("SELECT path, lang, summary FROM files WHERE layer = ? AND path LIKE 'config/%' ORDER BY path").all(LAYER) as { path: string; lang: string | null; summary: string }[];
    expect(files).toEqual([
      { path: "config/.env", lang: "dotenv", summary: "" },
      { path: "config/app.json", lang: "json", summary: "" },
      { path: "config/ci.yml", lang: "yaml", summary: "" },
      { path: "config/dock.ini", lang: "ini", summary: "" },
      { path: "config/editor.jsonc", lang: "json", summary: "" },
      { path: "config/tool.toml", lang: "toml", summary: "" },
    ]);
    // Linguist's generated list names pnpm's lockfile: the lockfiles rule leaves it out.
    expect(db.query("SELECT path FROM files WHERE layer = ? AND path = 'pnpm-lock.yaml'").all(LAYER)).toEqual([]);
    db.close();
  });

  test("no value of a settings file appears anywhere in the graph's database file", async () => {
    (await built()).close();
    const file = graphDbPath(project, null);
    const stored = [file, `${file}-wal`].filter(existsSync).map((f) => readFileSync(f).toString("latin1")).join("");
    expect(stored).toContain("FERRY_LINE");
    expect(stored).toContain("job.tag");
    expect(VALUES.filter((value) => stored.includes(value))).toEqual([]);
  });

  test("a key never hides a builtin of the same name: a call of `type` stays external", async () => {
    const db = await built();
    const states = db.query("SELECT call_state FROM edges WHERE layer = ? AND dst_name = 'type'").all(LAYER) as { call_state: string }[];
    expect(states).toEqual([{ call_state: "external" }]);
    db.close();
  });
});

describe("files left out by Linguist's own lists", () => {
  test("pnpm's lockfile is left out by the lockfiles rule, wherever it is", () => {
    expect(leftOutRule("pnpm-lock.yaml")).toBe("lockfiles");
    expect(leftOutRule("web/pnpm-lock.yaml")).toBe("lockfiles");
    expect(leftOutRule("config/pnpm.yaml")).toBeNull();
  });

  test("code-graph's vendored copy of Linguist's language list is left out through .gitattributes, and no other data file is", () => {
    const repo = path.resolve(import.meta.dir, "../..");
    const attributes = new GitAttributes(new Map([[".gitattributes", readFileSync(path.join(repo, ".gitattributes"), "utf8")]]));
    const vendored = "src/linguist/data/languages.yml";
    expect(leftOutRule(vendored, attributes.of(vendored))).toBe("linguist-vendored");
    for (const other of ["src/linguist/data/heuristics.yml", "data/languages.yml", "config/big.json"]) expect(leftOutRule(other, attributes.of(other))).toBeNull();
  });
});
