// A name that reaches a file through a re-export is resolved where it is declared, in
// TypeScript and Python (trustmybot/tmb#233). The import's resolve to the re-exporting file stays,
// and in TypeScript the import has a second edge, to the definition (trustmybot/code-graph#76).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";
import { gitRepo } from "../lib/project.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { type AreaEdges, areaEdges, BASE_LAYER, buildLayer, deadCode, lookupSymbol, openGraphDb, testsFor, upsertArea } from "../../src/index.ts";

const HUMAN: Actor = { kind: "human" };

setDefaultTimeout(30_000);

let project: string;
let store: Store;

/** Files that each `export *` from all the others: more paths between them than can be tried. */
const RING = 12;
const ring = (file: (i: number) => string, line: (i: number) => string, last: string): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: RING }, (_, i) => {
      const others = Array.from({ length: RING }, (_, j) => j).filter((j) => j !== i);
      return [file(i), `${others.map(line).join("\n")}\n${i === RING - 1 ? last : ""}`];
    }),
  );

/** The files of `ts/cut`: ten that each `export *` from all the others, three of their stars of a file outside. */
const CUT = 10;
const cutStars = (i: number): string[] => [
  ...Array.from({ length: CUT }, (_, j) => `f${j}`).filter((f) => f !== `f${i}`),
  ...(i === 0 ? ["y", "z"] : i === 1 ? ["x"] : []),
];
const stars = (names: string[]): string => names.map((name) => `export * from './${name}';\n`).join("");

const FIXTURE: Record<string, string> = {
  ...Object.fromEntries(Array.from({ length: CUT }, (_, i) => [`ts/cut/f${i}.ts`, stars(cutStars(i))])),
  ...Object.fromEntries(["w", "x", "y", "z"].map((end) => [`ts/cut/${end}.ts`, "export function a() { return 1; }\n"])),
  "ts/cut/top.ts": stars(["f1", "w"]),
  "ts/cut/use.ts": "import { a } from './top';\nexport function use() { a(); }\n",
  ...ring((i) => `ts/ring/r${i}.ts`, (j) => `export * from './r${j}';`, "export function around() { return 1; }\n"),
  "ts/ring/use.ts": "import { around, nowhere } from './r0';\nexport function use() { around(); nowhere(); }\n",
  ...ring((i) => `ring/r${i}.py`, (j) => `from .r${j} import *`, "\n\ndef around():\n    return 1\n"),
  "ring/use.py": "from .r0 import around, nowhere\n\n\ndef use():\n    around(); nowhere()\n",
  ".gitignore": ".code-graph/\n",
  "ts/a.ts": [
    "export function plain() { return 1; }",
    "export function original() { return 2; }",
    "export function imported() { return 3; }",
    "export function aliased() { return 4; }",
    "export function starred() { return 5; }",
    "export function shadowed() { return 6; }",
    "export function picked() { return 7; }",
    "export function inSpace() { return 8; }",
    "",
  ].join("\n"),
  "ts/other.ts": "export function picked() { return 9; }\n",
  "ts/index.ts": [
    "import { imported, aliased as other } from './a';",
    "export { plain } from './a';",
    "export { original as renamed } from './a';",
    "export { imported };",
    "export { other as reAliased };",
    "export * from './a';",
    "export { picked } from './other';",
    "export function shadowed() { return 0; }",
    "export * as space from './a';",
    "",
  ].join("\n"),
  // Two stars of f0 give two declarations, so it gives none; what f1 gives is not known.
  "ts/cut/load-none.ts": "const { a } = require('./f0');\nexport function use() { a(); }\n",
  "ts/cut/load-cut.ts": "const { a } = require('./f1');\nexport function use() { a(); }\n",
  "ts/chain/c.ts": "export function deep() { return 1; }\n",
  "ts/chain/b.ts": "export { deep } from './c';\n",
  "ts/chain/a.ts": "export { deep } from './b';\n",
  "ts/cycle/x.ts": "export { loop } from './y';\n",
  "ts/cycle/y.ts": "export { loop } from './x';\n",
  "ts/dup/one.ts": "export function twice() { return 1; }\nexport function onlyOne() { return 1; }\n",
  "ts/dup/two.ts": "export function twice() { return 2; }\n",
  "ts/dup/index.ts": "export * from './one';\nexport * from './two';\n",
  "ts/use.ts": [
    "import { plain, renamed, imported, reAliased, starred, shadowed, picked, space } from './index';",
    "import { deep } from './chain/a';",
    "import { loop } from './cycle/x';",
    "import { twice, onlyOne } from './dup/index';",
    "export function use() {",
    "  plain(); renamed(); imported(); reAliased(); starred(); shadowed(); picked(); space.inSpace();",
    "  deep(); loop(); twice(); onlyOne();",
    "}",
    "",
  ].join("\n"),
  "pkg/a.py": "def f():\n    return 1\n\n\ndef g():\n    return 2\n",
  "pkg/__init__.py": "from .a import f\nfrom .a import g as h\n",
  "listed/impl.py": '__all__ = ["shown"]\n\n\ndef shown():\n    return 1\n\n\ndef hidden():\n    return 2\n',
  "listed/__init__.py": "from .impl import *\n",
  "tupled/impl.py": '__all__ = ("tshown",)\n\n\ndef tshown():\n    return 1\n\n\ndef thidden():\n    return 2\n',
  "tupled/__init__.py": "from .impl import *\n",
  "public/impl.py": "def pub():\n    return 1\n\n\ndef _priv():\n    return 2\n",
  "public/__init__.py": "from .impl import *\n",
  "built/impl.py": 'names = ["built"]\n__all__ = list(names)\n\n\ndef built():\n    return 1\n',
  "built/__init__.py": "from .impl import *\n",
  "use.py": [
    "from pkg import f, h",
    "from listed import shown, hidden",
    "from tupled import tshown, thidden",
    "from public import pub, _priv",
    "from built import built",
    "",
    "",
    "def use():",
    "    f(); h(); shown(); hidden(); tshown(); thidden(); pub(); _priv(); built()",
    "",
  ].join("\n"),
};

type Links = Record<string, string | null>;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-reexports-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FIXTURE)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  // These test name-based resolution, so the repo names them; the default is type-based resolution (trustmybot/tmb#337).
  writeSetting(store, HUMAN, "graph_resolution", "name-based");
  await indexProject(project, store, { rebuild: false });
});

afterAll(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

/**
 * Each name a file's edges of `kinds` name, to `path:qualified_name` of what it resolves to, or null.
 * An import's edge to the definition behind a re-export is left out, or is read alone with `reExported`.
 */
async function linksFrom(file: string, kinds: string[], reExported = false): Promise<Links> {
  const view = await openView(project, store);
  try {
    const rows = view.db
      .query(
        `SELECT e.dst_name AS name, d.path AS path, d.qualified_name AS qualified FROM edges e
         JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = ? AND s.path = ? AND (e.kind = 'imports' AND e.hint IS '<re-exported>') = ? AND e.kind IN (${kinds.map(() => "?").join(", ")})`,
      )
      .all(view.layer, file, reExported ? 1 : 0, ...kinds) as { name: string; path: string | null; qualified: string | null }[];
    const out: Links = {};
    for (const r of rows) out[r.name] = r.path === null ? null : r.path === r.qualified ? r.path : `${r.path}:${r.qualified}`;
    return out;
  } finally {
    view.db.close();
  }
}

test("TypeScript: each re-export form is followed to the declaration", async () => {
  const calls = await linksFrom("ts/use.ts", ["calls", "instantiates"]);
  expect(calls.plain).toBe("ts/a.ts:plain"); // export { f } from
  expect(calls.renamed).toBe("ts/a.ts:original"); // export { f as g } from
  expect(calls.imported).toBe("ts/a.ts:imported"); // import, then export of the same name
  expect(calls.reAliased).toBe("ts/a.ts:aliased"); // import as, then export as
  expect(calls.starred).toBe("ts/a.ts:starred"); // export * from
  expect(calls.inSpace).toBe("ts/a.ts:inSpace"); // export * as ns from, then ns.f()
});

test("TypeScript: a name the file declares or exports by name wins over a star", async () => {
  const calls = await linksFrom("ts/use.ts", ["calls"]);
  expect(calls.shadowed).toBe("ts/index.ts:shadowed");
  expect(calls.picked).toBe("ts/other.ts:picked");
});

test("TypeScript: the import's resolve to the re-exporting file stays", async () => {
  const imports = await linksFrom("ts/use.ts", ["imports"]);
  expect(imports.plain).toBe("ts/index.ts");
  expect(imports.deep).toBe("ts/chain/a.ts");
});

test("TypeScript: the import has a second edge, to the definition; Python's has none", async () => {
  const { plain, renamed, deep, starred, picked, ...rest } = await linksFrom("ts/use.ts", ["imports"], true);
  expect({ plain, renamed, deep, starred, picked }).toEqual({
    plain: "ts/a.ts:plain",
    renamed: "ts/a.ts:original",
    deep: "ts/chain/c.ts:deep",
    starred: "ts/a.ts:starred",
    picked: "ts/other.ts:picked",
  });
  // A name the file declares, a module under a name, a cycle and two stars add no edge.
  expect(Object.keys(rest).sort()).toEqual(["imported", "onlyOne", "reAliased"]);
  expect(await linksFrom("use.py", ["imports"], true)).toEqual({});
});

test("a chain of three files is followed step by step", async () => {
  expect((await linksFrom("ts/use.ts", ["calls"])).deep).toBe("ts/chain/c.ts:deep");
});

test("a cycle of two files leaves the name unresolved", async () => {
  expect((await linksFrom("ts/use.ts", ["calls"])).loop).toBeNull();
});

test("files that each re-export all the others by a star give a name one of them declares, and no other", async () => {
  expect(await linksFrom("ts/ring/use.ts", ["calls"])).toEqual({ around: "ts/ring/r11.ts:around", nowhere: null });
  expect(await linksFrom("ring/use.py", ["calls"])).toEqual({ around: "ring/r11.py:around", nowhere: null });
});

test("a star beside files that re-export one another in too many ways to follow does not give the name", async () => {
  expect(await linksFrom("ts/cut/use.ts", ["calls"])).toEqual({ a: null });
  expect(await linksFrom("ts/cut/use.ts", ["imports"])).toEqual({ a: "ts/cut/top.ts" });
  expect(await linksFrom("ts/cut/use.ts", ["imports"], true)).toEqual({});
});

test("a loaded name is the file's own variable only when the module is known to give none", async () => {
  expect(await linksFrom("ts/cut/load-none.ts", ["calls"])).toEqual({ a: "ts/cut/load-none.ts:a", require: null });
  expect(await linksFrom("ts/cut/load-cut.ts", ["calls"])).toEqual({ a: null, require: null });
});

test("a name two stars bring from two declarations is unresolved; one star's own name is resolved", async () => {
  const calls = await linksFrom("ts/use.ts", ["calls"]);
  expect(calls.twice).toBeNull();
  expect(calls.onlyOne).toBe("ts/dup/one.ts:onlyOne");
});

test("Python: `from .a import f` makes f a name of the package, with or without a new name", async () => {
  const calls = await linksFrom("use.py", ["calls"]);
  expect(calls.f).toBe("pkg/a.py:f");
  expect(calls.h).toBe("pkg/a.py:g");
  expect((await linksFrom("use.py", ["imports"])).f).toBe("pkg/__init__.py");
});

test("Python: `import *` follows a plain `__all__` list or tuple, else the public names", async () => {
  const calls = await linksFrom("use.py", ["calls"]);
  expect(calls.shown).toBe("listed/impl.py:shown");
  expect(calls.hidden).toBeNull();
  expect(calls.tshown).toBe("tupled/impl.py:tshown");
  expect(calls.thidden).toBeNull();
  expect(calls.pub).toBe("public/impl.py:pub");
  expect(calls._priv).toBeNull();
});

test("Python: an `__all__` built by code is not followed", async () => {
  expect((await linksFrom("use.py", ["calls"])).built).toBeNull();
});

// A name imported through re-exporting files reaches its definition, under both strategies, and the
// file the import names keeps its edge (trustmybot/code-graph#76).
const THROUGH: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ESNext", module: "ESNext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true, strict: true, jsx: "preserve" }, include: ["**/*.ts", "**/*.tsx"] }),
  "src/ui/columns.ts": [
    'export const COLUMNS = ["a", "b"];',
    "export function format(s: string): string { return s; }",
    "export class Grid { rows = 1; }",
    "export interface Shape { ok: boolean }",
    "export type Alias = Shape | null;",
    "export enum Side { Left, Right }",
    "export const STARRED = 3;",
    "export function twice() { return 1; }",
    "export function renamedHere() { return 1; }",
    "export function nobody() { return 1; }",
    "",
  ].join("\n"),
  "src/ui/other.ts": "export function twice() { return 2; }\n",
  "src/ui/index.ts": [
    'export { COLUMNS, format, Grid, Side, renamedHere as renamed, nobody } from "./columns.ts";',
    'export type { Shape, Alias } from "./columns.ts";',
    "",
  ].join("\n"),
  "src/star.ts": 'export * from "./ui/columns.ts";\n',
  "src/stars.ts": 'export * from "./ui/columns.ts";\nexport * from "./ui/other.ts";\n',
  "src/chain.ts": 'export { COLUMNS } from "./ui/index.ts";\n',
  "src/direct.ts": 'import { COLUMNS } from "./ui/columns.ts";\nexport const direct = 1;\n',
  "src/a.ts": 'import { COLUMNS, format, Grid, Side, renamed } from "./ui/index.ts";\nexport const a = 1;\n',
  "src/types.ts": 'import type { Shape, Alias } from "./ui/index.ts";\nexport const t = 1;\n',
  "src/by-star.ts": 'import { STARRED } from "./star.ts";\nexport const s = 1;\n',
  "src/by-chain.ts": 'import { COLUMNS } from "./chain.ts";\nexport const c = 1;\n',
  "src/by-stars.ts": 'import { twice } from "./stars.ts";\nexport const w = 1;\n',
  "tests/columns.test.ts": 'import { COLUMNS } from "../src/ui/index.ts";\nexport const n = 1;\n',
  "src/Card.tsx": [
    "declare function memo<T>(f: T): T;",
    "export const Card = memo((p: { n: number }) => <i>{p.n}</i>);",
    "export function Own() { return <Card n={1} />; }",
    "",
  ].join("\n"),
  "src/cards.ts": 'export { Card } from "./Card.tsx";\n',
  "src/Page.tsx": 'import { Card } from "./Card.tsx";\nexport function Page() { return <Card n={2}></Card>; }\n',
  "src/Barrel.tsx": 'import { Card } from "./cards.ts";\nexport function Barrel() { return <Card n={3} />; }\n',
  "src/mixin.ts": [
    "export class Root { id = 1; }",
    "function mixin<T extends new (...args: any[]) => object>(base: T) { return class extends base { extra = 1; }; }",
    "export const Base = mixin(Root);",
    "export class Same extends Base {}",
    "",
  ].join("\n"),
  "src/mixins.ts": 'export { Base } from "./mixin.ts";\n',
  "src/Child.ts": 'import { Base } from "./mixin.ts";\nexport class Child extends Base {}\n',
  "src/Far.ts": 'import { Base } from "./mixins.ts";\nexport class Far extends Base {}\n',
};

describe.each(["name-based", "type-based"] as const)("an import through a re-exporting file, %s", (strategy) => {
  const LAYER = BASE_LAYER;
  let dir: string;
  let db: ReturnType<typeof openGraphDb>;

  beforeAll(async () => {
    await installPinnedTools();
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-through-reexports-")));
    git(dir, "init", "-q", "-b", "main");
    for (const [file, text] of Object.entries(THROUGH)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "first");
    const sha = git(dir, "rev-parse", "HEAD");
    db = openGraphDb(dir, null);
    expect((await buildLayer(db, dir, sha, LAYER, { force: true, strategy })).strategy).toBe(strategy);
    const area = (name: string, include: string[]) => expect("area" in upsertArea(db, HUMAN, { name, purpose: name, include, exclude: [] }, sha)).toBe(true);
    area("ui", ["src/ui/**"]);
    area("app", ["src/*.ts", "src/*.tsx"]);
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const card = (name: string, file?: string) => {
    const { cards } = lookupSymbol(db, LAYER, name, file);
    expect(cards).toHaveLength(1);
    return cards[0]!;
  };
  const importers = (name: string, file?: string) => card(name, file).importers.map((r) => r.path).sort();
  const callers = (name: string) => card(name).callers.map((r) => `${r.path}:${r.qualifiedName}`).sort();

  test("the symbol's card lists the importers through one or more files, and the test that only imports it", () => {
    expect(importers("COLUMNS")).toEqual(["src/a.ts", "src/by-chain.ts", "src/direct.ts", "tests/columns.test.ts"]);
    expect(card("COLUMNS").tests).toEqual(["tests/columns.test.ts"]);
    expect(testsFor(db, LAYER, ["COLUMNS"]).tests.map((t) => t.test)).toEqual(["tests/columns.test.ts"]);
  });

  test("functions, classes, enums, interfaces, type aliases, a renamed export and a star are followed", () => {
    for (const name of ["format", "Grid", "Side", "renamedHere"]) expect(importers(name)).toEqual(["src/a.ts"]);
    for (const name of ["Shape", "Alias"]) expect(importers(name)).toEqual(["src/types.ts"]);
    expect(importers("STARRED")).toEqual(["src/by-star.ts"]);
  });

  test("a name two stars bring from two declarations keeps only the edge to the named file", () => {
    expect(importers("twice", "src/ui/columns.ts")).toEqual([]);
    expect(importers("twice", "src/ui/other.ts")).toEqual([]);
    expect(importers("src/stars.ts")).toEqual(["src/by-stars.ts"]);
  });

  test("the re-exporting file keeps its importers and tests", () => {
    expect(importers("src/ui/index.ts")).toEqual(["src/a.ts", "src/types.ts", "tests/columns.test.ts"]);
    expect(card("src/ui/index.ts").tests).toEqual(["tests/columns.test.ts"]);
    expect(testsFor(db, LAYER, ["src/ui/index.ts"]).tests.map((t) => t.test)).toEqual(["tests/columns.test.ts"]);
    expect(importers("src/chain.ts")).toEqual(["src/by-chain.ts"]);
  });

  test("the edges between areas judge an import by the file it names", () => {
    const rows = (kind?: "import"): AreaEdges => areaEdges(db, LAYER, { from: "app", to: "ui", ...(kind && { kind }) });
    for (const answer of [rows("import"), rows()]) {
      if (answer.view !== "pairs") throw new Error(`expected pairs, got ${answer.view}`);
      expect(answer.pairs.map((p) => [p.source, p.target, p.count])).toEqual([
        ["src/a.ts", "src/ui/index.ts", 5],
        ["src/types.ts", "src/ui/index.ts", 2],
        ["src/direct.ts", "src/ui/columns.ts", 1],
      ]);
    }
  });

  test("the dead-code listing counts such an import as a use, and a bare re-export as none", () => {
    const listed = deadCode(db, LAYER).rows.map((r) => r.qualifiedName);
    for (const name of ["format", "Grid", "renamedHere"]) expect(listed).not.toContain(name);
    expect(listed).toContain("nobody");
  });

  test("a JSX element resolves to a component held by a const", () => {
    expect(callers("Card")).toEqual(["src/Barrel.tsx:Barrel", "src/Card.tsx:Own", "src/Page.tsx:Page"]);
  });

  test("a class that extends a const resolves to it, and the dead-code listing leaves the const out", () => {
    expect(callers("Base")).toEqual(["src/Child.ts:Child", "src/Far.ts:Far", "src/mixin.ts:Same"]);
    expect(deadCode(db, LAYER).rows.map((r) => r.qualifiedName)).not.toContain("Base");
  });
});

// An import that reaches a file's default export, directly or through any chain of re-exporting
// files and renames, links to the symbol the default export names.
const DEFAULTS: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ESNext", module: "ESNext", moduleResolution: "bundler", allowImportingTsExtensions: true, allowJs: true, noEmit: true, strict: true, jsx: "preserve", paths: { "@app/*": ["./src/*"] } }, include: ["**/*.ts", "**/*.tsx", "**/*.js"] }),
  // What a default export names: a function, a class, a const, a name given in a clause, and one in a cast.
  "src/total.ts": "export default function total(n: number): number { return n; }\n",
  "src/Cart.ts": "export default class Cart { size() { return 1; } }\n",
  "src/Panel.tsx": "const Panel = (p: { n: number }) => <i>{p.n}</i>;\nexport default Panel;\n",
  "src/limits.ts": "const LIMITS = [1, 2];\nexport { LIMITS as default };\n",
  "src/cast.ts": "function rounded(n: number): number { return n; }\nexport default rounded as (n: number) => number;\n",
  "src/over.ts": "export default function over(a: string): string;\nexport default function over(a: number): number;\nexport default function over(a: any): any { return a; }\n",
  "src/plain.js": "function plain() { return 1; }\nexport default plain;\n",
  // The chains.
  "src/index.ts": [
    'export { default as sum } from "./total.ts";',
    'import Basket from "./Cart.ts";',
    'import { default as Pane } from "./Panel.tsx";',
    "export { Basket, Pane as Board };",
    'export { default } from "./limits.ts";',
    "",
  ].join("\n"),
  "src/again.ts": 'import { sum } from "./index.ts";\nexport default sum;\n',
  "src/twice-named.ts": 'export { default } from "./hub.ts";\nexport { fetched } from "./fetched.ts";\n',
  "src/hub.ts": 'import { fetched } from "./twice-named.ts";\nexport default fetched;\n',
  "src/fetched.ts": "export function fetched() { return 1; }\n",
  // The uses: a call, a `new`, a JSX element, a value read and an extended class.
  "src/direct.tsx": [
    'import addUp from "./total.ts";',
    'import Box, { type Nothing } from "./Cart.ts";',
    'import { default as Side } from "./Panel.tsx";',
    'import caps from "./limits.ts";',
    'import cut from "./cast.ts";',
    'import both from "./over.ts";',
    'import simple from "./plain.js";',
    "export function directCalls() { return addUp(1) + cut(2) + both(3) + simple(); }",
    "export function directNew() { return new Box(); }",
    "export function directElement() { return <Side n={1} />; }",
    "export function directRead() { return [caps]; }",
    "export class Bigger extends Box {}",
    "export function shadow(addUp: () => number) { return addUp(); }",
    "",
  ].join("\n"),
  "src/far.tsx": [
    'import caps, { sum, Basket, Board as Wall } from "./index.ts";',
    'import again from "./again.ts";',
    'import got from "./twice-named.ts";',
    "export function farCalls() { return sum(1) + again(2) + got(); }",
    "export function farNew() { return new Basket(); }",
    "export function farElement() { return <Wall n={1}></Wall>; }",
    "export function farRead() { return [caps]; }",
    "",
  ].join("\n"),
  "src/aliased.tsx": [
    'import addUp from "@app/total";',
    'import Side from "@app/Panel";',
    "export function aliasedCall() { return addUp(1); }",
    "export function aliasedElement() { return <Side n={1} />; }",
    "",
  ].join("\n"),
  "tests/total.test.ts": 'import addUp from "../src/total.ts";\naddUp(1);\n',
  "tests/cart.test.ts": 'import { Basket } from "../src/index.ts";\nexport const n = 1;\n',
  // No symbol of its own, a star, a cycle and two declarations.
  "src/wrapped.tsx": "declare function memo<T>(f: T): T;\nfunction Inner(p: { n: number }) { return <i>{p.n}</i>; }\nexport default memo(Inner);\n",
  "src/table.ts": "export default { default: () => 1, run() { return 1; } };\n",
  "src/nameless.ts": "export default function () { return 1; }\n",
  "src/namelessClass.ts": "export default class { size() { return 1; } }\n",
  "src/star.ts": 'export * from "./total.ts";\n',
  "src/ring-a.ts": 'export { default } from "./ring-b.ts";\n',
  "src/ring-b.ts": 'import back from "./ring-a.ts";\nexport default back;\n',
  "src/one.ts": "export function either() { return 1; }\n",
  "src/two.ts": "export function either() { return 2; }\n",
  "src/both.ts": 'export * from "./one.ts";\nexport * from "./two.ts";\n',
  "src/unsure.ts": 'export { either as default } from "./both.ts";\n',
  "src/none.tsx": [
    'import Wrapped from "./wrapped.tsx";',
    'import table from "./table.ts";',
    'import nameless from "./nameless.ts";',
    'import Nameless from "./namelessClass.ts";',
    'import star from "./star.ts";',
    'import ring from "./ring-a.ts";',
    'import unsure from "./unsure.ts";',
    'import outside from "some-package";',
    "export function none() { ring(); star(); unsure(); outside(); return [<Wrapped n={1} />, table, nameless, new Nameless()]; }",
    "",
  ].join("\n"),
};

describe.each(["name-based", "type-based"] as const)("an import that reaches a default export, %s", (strategy) => {
  const LAYER = BASE_LAYER;
  let dir: string;
  let db: ReturnType<typeof openGraphDb>;

  beforeAll(async () => {
    await installPinnedTools();
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-default-exports-")));
    gitRepo(dir, DEFAULTS);
    db = openGraphDb(dir, null);
    expect((await buildLayer(db, dir, git(dir, "rev-parse", "HEAD"), LAYER, { force: true, strategy })).strategy).toBe(strategy);
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const card = (name: string, file?: string) => {
    const { cards } = lookupSymbol(db, LAYER, name, file);
    expect(cards).toHaveLength(1);
    return cards[0]!;
  };
  const importers = (name: string, file?: string) => [...new Set(card(name, file).importers.map((r) => r.path))].sort();
  const callers = (name: string, file?: string) => card(name, file).callers.map((r) => r.qualifiedName).sort();
  /** Each resolved edge out of a file to a symbol, as `kind symbol`. */
  const symbolsFrom = (file: string) =>
    (
      db
        .query(
          `SELECT DISTINCT e.kind || ' ' || d.path || ':' || d.qualified_name AS edge FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = ? AND s.path = ? AND d.kind <> 'file' ORDER BY 1`,
        )
        .all(LAYER, file) as { edge: string }[]
    ).map((r) => r.edge);

  test("the import links to the exported symbol, directly, through a tsconfig path and through re-exporting files", () => {
    expect(importers("total")).toEqual(["src/again.ts", "src/aliased.tsx", "src/direct.tsx", "src/far.tsx", "tests/total.test.ts"]);
    expect(importers("Cart")).toEqual(["src/direct.tsx", "src/far.tsx", "src/index.ts", "tests/cart.test.ts"]);
    expect(importers("Panel")).toEqual(["src/aliased.tsx", "src/direct.tsx", "src/far.tsx", "src/index.ts"]);
    expect(importers("LIMITS")).toEqual(["src/direct.tsx", "src/far.tsx"]);
    for (const name of ["rounded", "over", "plain"]) expect(importers(name)).toEqual(["src/direct.tsx"]);
  });

  test("the import has an edge to the file it names as well", () => {
    const files = (file: string) =>
      (
        db
          .query("SELECT DISTINCT d.path FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.kind = 'imports' AND d.kind = 'file' ORDER BY 1")
          .all(LAYER, file) as { path: string }[]
      ).map((r) => r.path);
    expect(files("tests/total.test.ts")).toEqual(["src/total.ts"]);
    expect(files("src/far.tsx")).toEqual(["src/again.ts", "src/index.ts", "src/twice-named.ts"]);
    expect(files("src/aliased.tsx")).toEqual(["src/Panel.tsx", "src/total.ts"]);
  });

  test("a call, a new, a JSX element, a value read and an extended class link to it", () => {
    expect(callers("total")).toEqual(expect.arrayContaining(["aliasedCall", "directCalls", "farCalls", "tests/total.test.ts"]));
    expect(callers("total")).not.toContain("shadow");
    expect(callers("Cart")).toEqual(expect.arrayContaining(["Bigger", "directNew", "farNew"]));
    expect(callers("Panel")).toEqual(expect.arrayContaining(["aliasedElement", "directElement", "farElement"]));
    for (const name of ["over", "plain"]) expect(callers(name)).toContain("directCalls");
    // The compiler types a call through a cast by the cast, so only name-based resolution links that call.
    if (strategy === "name-based") expect(callers("rounded")).toContain("directCalls");
    const readers = db
      .query("SELECT s.qualified_name AS name FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'references' AND d.qualified_name = 'LIMITS' ORDER BY 1")
      .all(LAYER) as { name: string }[];
    expect(readers.map((r) => r.name)).toEqual(["directRead", "farRead"]);
  });

  test("the symbol's tests are those that reach it through the default export", () => {
    expect(card("total").tests).toEqual(["tests/total.test.ts"]);
    expect(card("Cart").tests).toEqual(["tests/cart.test.ts"]);
    expect(testsFor(db, LAYER, ["total"]).tests.map((t) => t.test)).toEqual(["tests/total.test.ts"]);
  });

  test("a chain that passes one file twice under two names is no cycle", () => {
    expect(importers("fetched")).toEqual(["src/far.tsx", "src/hub.ts"]);
    expect(callers("fetched")).toContain("farCalls");
  });

  test("a default export with no symbol, a star, a cycle and an ambiguous name give the edge to the file alone", () => {
    const imports = symbolsFrom("src/none.tsx").filter((e) => e.startsWith("imports "));
    expect(imports).toEqual([]);
    expect(importers("Inner")).toEqual([]);
    for (const file of ["wrapped.tsx", "table.ts", "nameless.ts", "namelessClass.ts", "star.ts", "ring-a.ts", "unsure.ts"]) expect(importers(`src/${file}`)).toContain("src/none.tsx");
  });

  test("no use of such an import makes an edge by name", () => {
    if (strategy === "name-based") expect(symbolsFrom("src/none.tsx")).toEqual([]);
    expect(callers("Inner")).not.toContain("none");
  });
});
