// An area holds functions, not only files (trustmybot/tmb#308): the planner places a function or a
// class by its path and qualified name, the placements are kept beside the areas across a rebuild,
// a symbol's areas are its placements first, a member following the symbol around it, then its
// file's areas, and a re-check marks an area broken when a placed symbol is gone.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { areaFilter, areasOf, areasOfSymbols, BASE_LAYER, graphDbPath, openGraphDb, symbolAreaFilter, TESTS_AREA, UnknownAreaError, unplacedFiles, upsertArea } from "../../src/index.ts";
import { getAreaNative } from "../../src/native/index.ts";
import { indexProject, openView } from "../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../lib/workspace.ts";
import type { Actor, Store } from "../lib/workspace.ts";
import { git } from "../lib/git.ts";
import { openSqlite } from "../lib/graph-file.ts";

/** An area by id or name, with its placements: the Rust core's getArea (getArea of the deleted src/knowledge/areas.ts). */
const getArea = (db: Database, idOrName: string) => getAreaNative(db.filename, idOrName);

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const HUMAN: Actor = { kind: "human" };
const PLANNER: Actor = { kind: "agent", role: "planner", host: "claude-code" } as Actor;

let project: string;
let store: Store;

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

function commit(message: string): void {
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", message);
}

const UTILS = [
  "export function formatInvoice(n: number) { return `${n}`; }",
  "export function hashPassword(p: string) { return p; }",
  "export function slugify(s: string) { return s; }",
  "",
].join("\n");

const FIXTURE: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/utils.ts": UTILS,
  "src/invoice.ts": "export class Invoice {\n  total() { return 1; }\n  sign() { return 2; }\n}\n",
  "src/shared/strings.ts": "export function pad(s: string) { return s; }\n",
  "src/utils.test.ts": 'import { slugify } from "./utils";\nslugify("a");\n',
  "README.md": "# shop\n",
};

beforeEach(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-area-symbols-")));
  git(project, "init", "-q", "-b", "main");
  write(FIXTURE);
  commit("first");
  const opened = openProjectStore(project, { create: true });
  if (!opened.ok) throw opened.error;
  store = opened.store;
  writeSetting(store, HUMAN, "base_branch", "main");
  await indexProject(project, store, { rebuild: false });
});

afterEach(() => {
  store.close();
  rmSync(project, { recursive: true, force: true });
});

/** Runs `body` on the graph of the base branch, at its commit. */
async function onGraph<T>(body: (db: Database, commit: string) => T): Promise<T> {
  const view = await openView(project, store);
  try {
    return body(view.db, view.freshness.commit);
  } finally {
    view.db.close();
  }
}

type AreaInput = Parameters<typeof upsertArea>[2];
const area = (input: Partial<AreaInput> & { name: string }): AreaInput => ({ purpose: "x", include: [], exclude: [], ...input });

/** Writes an area and fails the test when it is refused. */
function place(db: Database, commitSha: string, input: Partial<AreaInput> & { name: string }): void {
  const result = upsertArea(db, PLANNER, area(input), commitSha);
  if ("reason" in result) throw new Error(result.reason);
}

describe("an area places functions and classes by name", () => {
  test("a placement names a symbol by its exact path and qualified name; one the base branch does not hold is refused with the name", async () => {
    await onGraph((db, sha) => {
      const placed = upsertArea(db, PLANNER, area({ name: "billing", placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] }), sha);
      expect("area" in placed && placed.area.placements).toEqual([{ path: "src/utils.ts", qualifiedName: "formatInvoice", present: true }]);
      // No pattern is needed when the area places a symbol, and its file count stays in files matched by pattern.
      expect("area" in placed && placed.area.files).toBe(0);
      for (const wrong of [
        { path: "src/utils.ts", qualifiedName: "formatinvoice" },
        { path: "src/utils.ts", qualifiedName: "chargeCard" },
        { path: "src/other.ts", qualifiedName: "formatInvoice" },
        { path: "src/utils.ts", qualifiedName: "" },
      ]) {
        const refused = upsertArea(db, PLANNER, area({ name: "login", placements: [wrong] }), sha);
        expect(refused).toEqual({ reason: `these placements name no symbol of the base branch: ${wrong.path}#${wrong.qualifiedName}` });
      }
      expect(getArea(db, "login")).toBeNull();
      // An area with neither a pattern nor a placement is refused.
      expect(upsertArea(db, PLANNER, area({ name: "empty" }), sha)).toMatchObject({ reason: expect.stringContaining("at least one pattern to include or one symbol placed by name") });
      // "tests" stays built in: written with no pattern, it keeps its test rule.
      place(db, sha, { name: TESTS_AREA });
      expect(getArea(db, TESTS_AREA)).toMatchObject({ builtin: true, files: 1 });
    });
  });

  test("writing an area again replaces its placements; removing the area removes them", async () => {
    await onGraph((db, sha) => {
      place(db, sha, { name: "billing", placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }, { path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
      expect(getArea(db, "billing")!.placements.map((p) => p.qualifiedName)).toEqual(["formatInvoice"]);
      place(db, sha, { name: "billing", include: ["src/shared"], placements: [{ path: "src/invoice.ts", qualifiedName: "Invoice" }] });
      expect(getArea(db, "billing")!.placements.map((p) => p.qualifiedName)).toEqual(["Invoice"]);
      db.run("DELETE FROM areas WHERE name = 'billing'");
      expect((db.query("SELECT COUNT(*) AS n FROM area_placements").get() as { n: number }).n).toBe(0);
    });
  });

  test("placements are stored in their own table beside the areas and survive a rebuild", async () => {
    await onGraph((db, sha) => place(db, sha, { name: "billing", placements: [{ path: "src/invoice.ts", qualifiedName: "Invoice" }] }));
    await indexProject(project, store, { rebuild: true });
    await onGraph((db) => {
      const rows = db.query("SELECT a.name, p.path, p.qualified_name, p.present FROM area_placements p JOIN areas a ON a.id = p.area_id").all();
      expect(rows).toEqual([{ name: "billing", path: "src/invoice.ts", qualified_name: "Invoice", present: 1 }]);
      expect(getArea(db, "billing")).toMatchObject({ status: "ok" });
    });
  });
});

describe("a symbol's areas", () => {
  test("its placements come first, then its file's areas; a function nobody placed has its file's areas alone", async () => {
    await onGraph((db, sha) => {
      place(db, sha, { name: "shared", include: ["src/utils.ts", "src/shared"] });
      place(db, sha, { name: "billing", placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
      place(db, sha, { name: "login", placements: [{ path: "src/utils.ts", qualifiedName: "hashPassword" }] });
      const of = (qualifiedName: string, file = "src/utils.ts") => areasOfSymbols(db, BASE_LAYER, [{ path: file, qualifiedName }])[0];
      expect(of("formatInvoice")).toEqual(["billing", "shared"]);
      expect(of("hashPassword")).toEqual(["login", "shared"]);
      expect(of("slugify")).toEqual(["shared"]);
      expect(of("pad", "src/shared/strings.ts")).toEqual(["shared"]);
      // Several symbols at once answer in the order asked.
      expect(areasOfSymbols(db, BASE_LAYER, [{ path: "src/utils.ts", qualifiedName: "slugify" }, { path: "src/utils.ts", qualifiedName: "formatInvoice" }])).toEqual([["shared"], ["billing", "shared"]]);
    });
  });

  test("a member follows the nearest placed symbol around it, unless it is placed itself", async () => {
    await onGraph((db, sha) => {
      const methods = (db.query("SELECT qualified_name FROM symbols WHERE layer = ? AND path = 'src/invoice.ts' AND kind = 'method' ORDER BY start_line").all(BASE_LAYER) as { qualified_name: string }[]).map((r) => r.qualified_name);
      const [total, sign] = methods;
      expect(methods.length).toBe(2);
      place(db, sha, { name: "billing", placements: [{ path: "src/invoice.ts", qualifiedName: "Invoice" }] });
      place(db, sha, { name: "login", placements: [{ path: "src/invoice.ts", qualifiedName: sign! }] });
      const of = (qualifiedName: string) => areasOfSymbols(db, BASE_LAYER, [{ path: "src/invoice.ts", qualifiedName }])[0];
      expect(of("Invoice")).toEqual(["billing"]);
      expect(of(total!)).toEqual(["billing"]);
      expect(of(sign!)).toEqual(["login"]);
    });
  });

  test("several placements order as areas do: nested before parent, then by name", async () => {
    await onGraph((db, sha) => {
      const formatInvoice = [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }];
      place(db, sha, { name: "money", placements: formatInvoice });
      place(db, sha, { name: "invoices", placements: formatInvoice, parent: "money" });
      place(db, sha, { name: "audit", placements: formatInvoice });
      expect(areasOfSymbols(db, BASE_LAYER, formatInvoice)[0]).toEqual(["invoices", "audit", "money"]);
    });
  });

  test("a file is also in every area that places one of its symbols, after its areas by pattern", async () => {
    await onGraph((db, sha) => {
      place(db, sha, { name: "shared", include: ["src/utils.ts"] });
      place(db, sha, { name: "login", placements: [{ path: "src/utils.ts", qualifiedName: "hashPassword" }] });
      place(db, sha, { name: "billing", placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
      const of = areasOf(db, ["src/utils.ts", "src/utils.test.ts", "src/shared/strings.ts"]);
      expect(of.get("src/utils.ts")).toEqual(["shared", "billing", "login"]);
      expect(of.get("src/utils.test.ts")).toEqual([TESTS_AREA]);
      expect(of.get("src/shared/strings.ts")).toEqual([]);
    });
  });

  test("a filter over symbols keeps one when any of its areas matches and drops one when any is skipped", async () => {
    await onGraph((db, sha) => {
      place(db, sha, { name: "shared", include: ["src/utils.ts"] });
      place(db, sha, { name: "billing", placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
      place(db, sha, { name: "invoices", placements: [{ path: "src/invoice.ts", qualifiedName: "Invoice" }], parent: "billing" });
      const symbol = (file: string, qualifiedName: string) => ({ path: file, qualifiedName });
      expect(symbolAreaFilter(db, BASE_LAYER, {})).toBeNull();
      const onlyBilling = symbolAreaFilter(db, BASE_LAYER, { area: "billing" })!;
      expect(onlyBilling(symbol("src/utils.ts", "formatInvoice"))).toBe(true);
      expect(onlyBilling(symbol("src/invoice.ts", "Invoice"))).toBe(true);
      expect(onlyBilling(symbol("src/utils.ts", "slugify"))).toBe(false);
      const onlyShared = symbolAreaFilter(db, BASE_LAYER, { area: "shared" })!;
      expect(onlyShared(symbol("src/utils.ts", "formatInvoice"))).toBe(true);
      const noBilling = symbolAreaFilter(db, BASE_LAYER, { skip: ["billing"] })!;
      expect(noBilling(symbol("src/utils.ts", "formatInvoice"))).toBe(false);
      expect(noBilling(symbol("src/invoice.ts", "Invoice"))).toBe(false);
      expect(noBilling(symbol("src/utils.ts", "slugify"))).toBe(true);
      expect(() => symbolAreaFilter(db, BASE_LAYER, { area: "shipping" })).toThrow(UnknownAreaError);
      // The path filter keeps a file that holds a symbol the area places.
      const files = areaFilter(db, BASE_LAYER, { area: "billing" })!;
      expect(files("src/invoice.ts")).toBe(true);
      expect(files("src/shared/strings.ts")).toBe(false);
      expect(areaFilter(db, BASE_LAYER, { skip: ["invoices"] })!("src/invoice.ts")).toBe(false);
    });
  });
});

describe("the re-check and what is not placed yet", () => {
  test("a re-check marks an area broken, naming the symbol, when a placed symbol is gone", async () => {
    await onGraph((db, sha) => {
      place(db, sha, { name: "login", placements: [{ path: "src/utils.ts", qualifiedName: "hashPassword" }] });
      place(db, sha, { name: "billing", placements: [{ path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
    });
    write({ "src/utils.ts": UTILS.replace("hashPassword", "hashSecret") });
    commit("rename hashPassword");
    await indexProject(project, store, { rebuild: true });
    await onGraph((db) => {
      const login = getArea(db, "login")!;
      expect(login.status).toBe("broken");
      expect(login.statusReason).toContain("src/utils.ts#hashPassword");
      expect(login.placements).toEqual([{ path: "src/utils.ts", qualifiedName: "hashPassword", present: false }]);
      // An area that places symbols and has no pattern is not broken for matching no file.
      expect(getArea(db, "billing")).toMatchObject({ status: "ok", statusReason: null, files: 0 });
    });
  });

  test("a file no pattern matches that holds a placed symbol is not listed as not placed, and the size counts files only", async () => {
    await onGraph((db, sha) => {
      const before = unplacedFiles(db, BASE_LAYER);
      expect(before.files).toContain("src/invoice.ts");
      place(db, sha, { name: "billing", include: ["src/shared"], placements: [{ path: "src/invoice.ts", qualifiedName: "Invoice" }, { path: "src/utils.ts", qualifiedName: "formatInvoice" }] });
      const after = unplacedFiles(db, BASE_LAYER);
      expect(after.files).not.toContain("src/invoice.ts");
      expect(after.files).not.toContain("src/utils.ts");
      expect(after.count).toBe(before.count - 3);
      // Counted in files matched by pattern; the two placements add none.
      expect(getArea(db, "billing")).toMatchObject({ files: 1, filesWhenWritten: 1 });
    });
    await indexProject(project, store, { rebuild: true });
    await onGraph((db) => expect(getArea(db, "billing")).toMatchObject({ status: "ok", files: 1 }));
  });
});

describe("graph schema 20", () => {
  test("a graph at schema 19 opens with the area_placements table and keeps its areas", async () => {
    await onGraph((db, sha) => place(db, sha, { name: "shared", include: ["src/shared"] }));
    // The file as schema 19 left it: no table of placements.
    const old = openSqlite(graphDbPath(project, null));
    old.run("DROP TABLE area_placements");
    old.run("PRAGMA user_version = 19");
    old.close();
    const db = openGraphDb(project, null);
    try {
      const columns = (db.query("SELECT name FROM pragma_table_info('area_placements') ORDER BY cid").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toEqual(["area_id", "ordinal", "path", "qualified_name", "present"]);
      expect(getArea(db, "shared")).toMatchObject({ include: ["src/shared"], placements: [] });
    } finally {
      db.close();
    }
  });
});
