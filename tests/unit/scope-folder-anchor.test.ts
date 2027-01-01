// A folder path as a scope's anchor (CODE_GRAPH.md "Consumers"): every file under it, at any depth,
// is in scope with the reason `anchor`, and widens to its callers, importers and tests as a file
// anchor does, up to a bound past which the files are listed and counted as not widened. A file or a
// symbol of exactly the same name wins, a symbol whose full name only ends in it or differs by case does
// not, and a path that names the repo's root or no folder stays unresolved.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { areaFilter, scope, type ScopeResult, symbolAreaFilter } from "../../src/index.ts";
import { scopeLinesNative } from "../../src/native/index.ts";
import { git } from "../lib/git.ts";
import { indexProject, openProjectStore, openView, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";

setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
/** The most files of anchored folders one scope widens: FOLDER_FILES_WIDENED_MAX in rust/read/src/scope.rs. */
const FOLDER_FILES_WIDENED_MAX = 30;
/** How many files `parts/` holds past the bound. */
const PAST = 3;
const PARTS = FOLDER_FILES_WIDENED_MAX + PAST;
const pad = (i: number) => String(i).padStart(3, "0");
const part = (i: number) => `parts/p${pad(i)}.ts`;
const user = (i: number) => `users/u${pad(i)}.ts`;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/billing/charge.ts": "export function charge(n: number): number {\n  return n;\n}\n",
  "src/billing/tax/rates.ts": "export function rateOf(n: number): number {\n  return n / 5;\n}\n",
  "src/billing/LICENSE": "No language code-graph reads.\n",
  // Beside the folder, with its name as a prefix.
  "src/billing.ts": "export const billingOn = true;\n",
  "src/billing-old/legacy.ts": "export function legacy(): number {\n  return 0;\n}\n",
  "src/checkout.ts": 'import { charge } from "./billing/charge";\nexport function checkout(): number {\n  return charge(2);\n}\n',
  "src/quote.ts": 'import { rateOf } from "./billing/tax/rates";\nexport function quote(): number {\n  return rateOf(2);\n}\n',
  "tests/charge.test.ts": 'import { charge } from "../src/billing/charge";\ncharge(3);\n',
  // A folder and a function of one name.
  "ledger/book.ts": "export function openBook(): number {\n  return 1;\n}\n",
  "src/entries.ts": "export function ledger(): number {\n  return 2;\n}\n",
  // A folder, a file and nested code of one short name each, code with the name of none of them, and a
  // folder whose name a function has in another case.
  "vault/door.ts": "export function openDoor(): number {\n  return 1;\n}\n",
  gate: "No language code-graph reads.\n",
  "depot/shelf.ts": "export function fillShelf(): number {\n  return 1;\n}\n",
  "src/bank.cc": "namespace bank {\nint vault() { return 1; }\nint gate() { return 2; }\nint teller() { return 3; }\n}\n",
  "src/stock.ts": "export function Depot(): number {\n  return 4;\n}\n",
  // A folder of more files than one scope widens, each used by its own file.
  ...Object.fromEntries(Array.from({ length: PARTS }, (_, i) => [part(i), `export function make${pad(i)}(): number {\n  return ${i};\n}\n`])),
  ...Object.fromEntries(
    Array.from({ length: PARTS }, (_, i) => [user(i), `import { make${pad(i)} } from "../parts/p${pad(i)}";\nexport function use${pad(i)}(): number {\n  return make${pad(i)}();\n}\n`]),
  ),
};

let project: string;
let store: Store;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-graph-scope-folder-")));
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

async function scoped(anchors: string[], skip?: string[]): Promise<ScopeResult> {
  const view = await openView(project, store);
  try {
    const path = skip === undefined ? null : areaFilter(view.db, view.layer, { skip });
    const symbol = skip === undefined ? null : symbolAreaFilter(view.db, view.layer, { skip });
    const filter = path === null || symbol === null ? null : { path, symbol };
    return scope(view.db, view.layer, { objective: "", anchors, filter });
  } finally {
    view.db.close();
  }
}

const all = (result: ScopeResult) => [...result.files, ...result.tests];
const viaOf = (result: ScopeResult, file: string): string[] | undefined => all(result).find((f) => f.path === file)?.via;
const anchored = (result: ScopeResult): string[] =>
  all(result)
    .filter((f) => f.via.includes("anchor"))
    .map((f) => f.path)
    .sort();

describe("a folder path as an anchor", () => {
  test.each(["src/billing", "src/billing/", "./src/billing", " ./src/billing/ "])("%p gives every file under it, at any depth, as an anchor", async (anchor) => {
    const result = await scoped([anchor]);
    expect(anchored(result)).toEqual(["src/billing/LICENSE", "src/billing/charge.ts", "src/billing/tax/rates.ts"]);
    expect(result.unresolvedAnchors).toEqual([]);
    expect(result).not.toHaveProperty("anchorSuggestions");
    expect(result).not.toHaveProperty("folderFilesNotWidened");
  });

  test("brings in what anchors on each of its files bring in: callers, importers and tests", async () => {
    const result = await scoped(["src/billing"]);
    expect(viaOf(result, "src/checkout.ts")).toEqual(["caller:charge", "import:charge", "import:src/billing/charge.ts"]);
    expect(viaOf(result, "src/quote.ts")).toContain("caller:rateOf");
    expect(result.tests.map((f) => f.path)).toEqual(["tests/charge.test.ts"]);
    expect(result).toEqual(await scoped(["src/billing/LICENSE", "src/billing/charge.ts", "src/billing/tax/rates.ts"]));
  });

  test("past the bound its files are listed, not widened, and counted in the answer and its text", async () => {
    const result = await scoped(["parts"]);
    expect(anchored(result)).toEqual(Array.from({ length: PARTS }, (_, i) => part(i)));
    expect(all(result).filter((f) => f.path.startsWith("users/")).map((f) => f.path).sort()).toEqual(Array.from({ length: FOLDER_FILES_WIDENED_MAX }, (_, i) => user(i)));
    expect(result.folderFilesNotWidened).toBe(PAST);
    expect(scopeLinesNative(result)).toContain(`Not widened: ${PAST} files of the anchored folders, listed without their callers, importers and tests; anchor one to widen it.`);
  });

  test("the bound counts neither a file twice nor a file that is an anchor itself, whichever comes first", async () => {
    const last = part(PARTS - 1);
    for (const anchors of [["parts", "parts/", last], [last, "parts"]]) {
      const result = await scoped(anchors);
      expect(viaOf(result, user(PARTS - 1))).toContain(`caller:make${pad(PARTS - 1)}`);
      expect(result.folderFilesNotWidened).toBe(PAST - 1);
    }
  });

  test("its files stay under an area filter, and what they bring in does not", async () => {
    // The test is in the built-in tests area, so skipping that area keeps it only as an anchor.
    expect(anchored(await scoped(["tests"], ["tests"]))).toEqual(["tests/charge.test.ts"]);
    expect((await scoped(["src/billing"], ["tests"])).tests).toEqual([]);
  });
});

describe("a path that is no folder anchor", () => {
  test("a file of the name, or a symbol, wins over the folder; a trailing slash names the folder", async () => {
    expect(anchored(await scoped(["src/billing.ts"]))).toEqual(["src/billing.ts"]);
    expect(anchored(await scoped(["ledger"]))).toEqual(["src/entries.ts"]);
    expect(anchored(await scoped(["ledger/"]))).toEqual(["ledger/book.ts"]);
  });

  test("a folder or a file wins over code whose full name ends in its name or that differs by case, and such code is found where neither has the name", async () => {
    expect(anchored(await scoped(["vault"]))).toEqual(["vault/door.ts"]);
    expect(anchored(await scoped(["gate"]))).toEqual(["gate"]);
    expect(anchored(await scoped(["depot"]))).toEqual(["depot/shelf.ts"]);
    for (const anchor of ["teller", "bank.vault", "bank.gate"]) expect(anchored(await scoped([anchor]))).toEqual(["src/bank.cc"]);
    for (const anchor of ["Depot", "DEPOT"]) expect(anchored(await scoped([anchor]))).toEqual(["src/stock.ts"]);
  });

  test("the repo's root, an empty path and a folder in another case stay unresolved", async () => {
    const anchors = [".", "./", "/", " ", "SRC/billing", "src/bill"];
    const result = await scoped(anchors);
    expect(all(result)).toEqual([]);
    expect(result.unresolvedAnchors).toEqual(anchors);
  });

  test("a path of no folder and no file still gets the nearest files", async () => {
    const result = await scoped(["src/charge.ts"]);
    expect(result.unresolvedAnchors).toEqual(["src/charge.ts"]);
    expect(result.anchorSuggestions).toEqual([{ anchor: "src/charge.ts", nearest: [{ qualifiedName: "src/billing/charge.ts", kind: "file", path: "src/billing/charge.ts" }] }]);
  });
});
