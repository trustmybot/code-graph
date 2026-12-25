// Settings keys on a symbol's card (CODE_GRAPH.md, "Settings keys"): the card of a symbol or a file lists
// the keys it reads, each with its file and line; the card of a setting lists the symbols that read it,
// and the readers of each key below it with the key they read. Both lists are cut at the card's limit.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CARD_LIST_MAX } from "./helpers/lookups.ts";
import { lookupSymbol, type SymbolCard } from "../../src/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "host-a" };
const OVER = CARD_LIST_MAX + 5;
const pad = (i: number) => String(i).padStart(2, "0");

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "config/app.json": ['{', '  "version": "1.0.0",', '  "name": "app",', '  "server": {', '    "host": "h",', '    "port": 1', "  }", "}", ""].join("\n"),
  "src/server.ts": [
    'import app from "../config/app.json";',
    "export function readPort(): number {",
    "  return app.server.port + app.server.port;",
    "}",
    "export function readHost(): string[] {",
    "  return [1].map(() => app.server.host);",
    "}",
    "export function readServer(): unknown {",
    "  return app.server;",
    "}",
    "export function appVersion(): string {",
    "  const a = app.version;",
    "  const b = app.version;",
    "  return a + b;",
    "}",
    "",
  ].join("\n"),
  // A read at the file's top is the file's own.
  "src/boot.ts": ['import app from "../config/app.json";', "console.log(app.version);", ""].join("\n"),
  // More keys read by one symbol than a card lists.
  "config/wide.json": `{\n${Array.from({ length: OVER }, (_, i) => `  "k${pad(i)}": ${i}`).join(",\n")}\n}\n`,
  "src/wide.ts": ['import wide from "../config/wide.json";', "export function readAll(): number[] {", "  return [", ...Array.from({ length: OVER }, (_, i) => `    wide.k${pad(i)},`), "  ];", "}", ""].join("\n"),
  // More readers of one key than a card lists.
  "config/many.json": '{ "shared": 1 }\n',
  "src/many.ts": ['import many from "../config/many.json";', ...Array.from({ length: OVER }, (_, i) => `export function readShared${pad(i)}() { return many.shared; }`), ""].join("\n"),
};

let project: string;
let store: Store;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-setting-readers-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
});

afterAll(() => {
  store?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

async function cardOf(name: string, file?: string): Promise<SymbolCard> {
  const view = await openView(project, store);
  try {
    const [card] = lookupSymbol(view.db, view.layer, name, file).cards;
    if (card === undefined) throw new Error(`no card for ${name}`);
    return card;
  } finally {
    view.db.close();
  }
}

/** A setting read as `key file:line @ read lines`. */
const readText = (r: SymbolCard["settingsRead"][number]) => `${r.name} ${r.path}:${r.line} @ ${r.lines.join(",")}`;
/** A reader as `reader path:lines key`. */
const readerText = (r: SymbolCard["settingReaders"][number]) => `${r.qualifiedName} ${r.path}:${r.lines.join(",")} ${r.key}`;

describe("a symbol's card lists the settings it reads", () => {
  test("each key read once, with its file and line and the line of its first read in the symbol", async () => {
    expect((await cardOf("readPort")).settingsRead).toEqual([{ name: "server.port", path: "config/app.json", line: 6, lines: [3], moreLines: 0 }]);
    expect((await cardOf("appVersion")).settingsRead.map(readText)).toEqual(["version config/app.json:2 @ 12"]);
    expect((await cardOf("readServer")).settingsRead.map(readText)).toEqual(["server config/app.json:4 @ 9"]);
  });

  test("a read in an unnamed function inside a named symbol is the named symbol's", async () => {
    expect((await cardOf("readHost")).settingsRead.map(readText)).toEqual(["server.host config/app.json:5 @ 6"]);
  });

  test("a file's card lists every key read in it", async () => {
    const card = await cardOf("src/server.ts");
    expect(card.settingsRead.map(readText)).toEqual([
      "server config/app.json:4 @ 9",
      "server.host config/app.json:5 @ 6",
      "server.port config/app.json:6 @ 3",
      "version config/app.json:2 @ 12",
    ]);
    expect(card.settingReaders).toEqual([]);
  });

  test("a symbol that reads no key lists none, and a code symbol has no setting readers", async () => {
    const card = await cardOf("readShared00");
    expect(card.settingReaders).toEqual([]);
    expect((await cardOf("config/app.json")).settingsRead).toEqual([]);
  });

  test(`more keys than ${CARD_LIST_MAX}: the list is cut at the limit, in order, and the card says how many more`, async () => {
    const card = await cardOf("readAll");
    expect(card.settingsRead).toHaveLength(CARD_LIST_MAX);
    expect(card.settingsRead[0]!.name).toBe("k00");
    expect(card.settingsRead.at(-1)!.name).toBe(`k${CARD_LIST_MAX - 1}`);
    expect(card.more.settingsRead).toBe(OVER - CARD_LIST_MAX);
  });
});

describe("a setting's card lists its readers", () => {
  test("a leaf key: the symbols that read it, as reference rows with the key", async () => {
    const card = await cardOf("server.port");
    expect(card.settingReaders).toEqual([{ qualifiedName: "readPort", kind: "function", path: "src/server.ts", lines: [3], moreLines: 0, key: "server.port" }]);
    expect(card.more.settingReaders).toBe(0);
  });

  test("a key with keys below it: its own readers and the readers of each key below it, with the key they read", async () => {
    const card = await cardOf("server");
    expect(card.settingReaders.map(readerText)).toEqual(["readServer src/server.ts:9 server", "readHost src/server.ts:6 server.host", "readPort src/server.ts:3 server.port"]);
  });

  test("a key with no reader lists none, and a setting has no callers, importers, callees or unresolved references", async () => {
    const card = await cardOf("name", "config/app.json");
    expect(card.settingReaders).toEqual([]);
    expect(card.callers).toEqual([]);
    expect(card.importers).toEqual([]);
    expect(card.callees).toEqual([]);
    expect(card.unresolved.count).toBe(0);
  });

  test(`more readers than ${CARD_LIST_MAX}: the list is cut at the limit, in order, and the card says how many more`, async () => {
    const card = await cardOf("shared");
    expect(card.settingReaders).toHaveLength(CARD_LIST_MAX);
    expect(card.settingReaders[0]!.qualifiedName).toBe("readShared00");
    expect(card.settingReaders.at(-1)!.qualifiedName).toBe(`readShared${CARD_LIST_MAX - 1}`);
    expect(card.settingReaders.every((r) => r.key === "shared")).toBe(true);
    expect(card.more.settingReaders).toBe(OVER - CARD_LIST_MAX);
  });
});


describe("where the card is shown", () => {
  test("the symbol lookup's answer carries both lists", async () => {
    expect((await cardOf("readPort")).settingsRead.map(readText)).toEqual(["server.port config/app.json:6 @ 3"]);
    expect((await cardOf("server")).settingReaders.map(readerText)).toEqual(["readServer src/server.ts:9 server", "readHost src/server.ts:6 server.host", "readPort src/server.ts:3 server.port"]);
  });
});

describe("a read of a key is no call", () => {
  test("a symbol's card lists a key it reads in settingsRead only: not among its callees, and not in its call counts", async () => {
    const card = await cardOf("readHost");
    expect(card.settingsRead.map(readText)).toEqual(["server.host config/app.json:5 @ 6"]);
    expect(card.callees.map((c) => c.edge)).not.toContain("reads_config");
    expect(card.callees.map((c) => c.name)).not.toContain("server.host");
    expect(card.more.callees).toBe(0);
    const written = card.callees.filter((c) => c.state !== null).reduce((n, c) => n + c.lines.length, 0);
    expect(card.calls.resolved + card.calls.external + card.calls.unresolved).toBe(written);
    const reader = await cardOf("readPort");
    expect(reader.callees).toEqual([]);
    expect(reader.calls).toEqual({ resolved: 0, external: 0, unresolved: 0 });
  });

  test("a file's card lists a read at its top in settingsRead only, not among its callees", async () => {
    const card = await cardOf("src/boot.ts");
    expect(card.settingsRead.map(readText)).toEqual(["version config/app.json:2 @ 2"]);
    expect(card.callees.map((c) => c.edge)).not.toContain("reads_config");
    expect(card.callees.map((c) => c.name)).not.toContain("version");
  });

});

describe("a settings file's card lists the readers of its keys", () => {
  test("every key's readers, each with the key it reads, and no callers or callees from the reads", async () => {
    const card = await cardOf("config/app.json");
    expect(card.settingReaders.map(readerText)).toEqual([
      "readServer src/server.ts:9 server",
      "readHost src/server.ts:6 server.host",
      "readPort src/server.ts:3 server.port",
      "src/boot.ts src/boot.ts:2 version",
      "appVersion src/server.ts:12 version",
    ]);
    expect(card.more.settingReaders).toBe(0);
    expect(card.callers).toEqual([]);
    expect(card.callees).toEqual([]);
    expect(card.possibleCallers).toEqual([]);
    expect(card.possibleCallees).toEqual([]);
    expect(card.calls).toEqual({ resolved: 0, external: 0, unresolved: 0 });
  });

  test("a setting's card has no callers or callees from the reads of it", async () => {
    const card = await cardOf("server.port");
    expect(card.callers).toEqual([]);
    expect(card.callees).toEqual([]);
    expect(card.possibleCallers).toEqual([]);
    expect(card.possibleCallees).toEqual([]);
  });

  test(`more readers than ${CARD_LIST_MAX}: the list is cut at the limit, in order, and the card says how many more`, async () => {
    const card = await cardOf("config/many.json");
    expect(card.settingReaders).toHaveLength(CARD_LIST_MAX);
    expect(card.settingReaders[0]!.qualifiedName).toBe("readShared00");
    expect(card.settingReaders.every((r) => r.key === "shared")).toBe(true);
    expect(card.more.settingReaders).toBe(OVER - CARD_LIST_MAX);
  });

});
