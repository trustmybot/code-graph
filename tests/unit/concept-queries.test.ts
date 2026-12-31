// The survey of a repo's concepts (CODE_GRAPH.md, "Concepts"): the names alone, pages that together
// give each concept once within the answer cap, the concepts anchored in a file, a folder or an area,
// the files no concept is anchored in, and the anchors no product code calls, which agree with the
// dead-code listing in both strategies. The query, `code-graph concept list` and
// code_graph_concept_list answer alike, and a call with the old fields alone answers as it did.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Actor, type Concept, conceptPage, type ConceptPaging, deadCode, listConcepts, openGraphDb, openGraphDbReadOnly, parseAnchor, UnknownAreaError, upsertArea, upsertConcept } from "../../src/index.ts";
import { GraphSession } from "../../src/mcp/index.ts";
import { commitFiles, gitRepo } from "../lib/project.ts";
import { MAIN_LAYER } from "../lib/values.ts";
import { errorsOf, runCli } from "./rust-cli.ts";

setDefaultTimeout(60_000);

const ACTOR: Actor = { kind: "human" };
const ANSWER_CAP = 20_000;
const lines = (...text: string[]): string => [...text, ""].join("\n");

const FILES: Record<string, string> = {
  "src/shop/total.ts": lines(
    "export function total(n: number): number { return tax(n); }",
    "function tax(n: number): number { return n * 2; }",
    "export function unusedTotal(): number { return 1; }",
    "export function fileLocal(): number { return 3; }",
    "export const localValue = fileLocal();",
    "export interface Order { id: number }",
  ),
  "src/shop/deep/refund.ts": lines("export function refund(): number { return step(); }", "export function step(): number { return 4; }"),
  "src/shop/index.ts": 'export { given } from "./given.ts";\n',
  "src/shop/given.ts": "export function given(): number { return 5; }\n",
  "src/shopping/list.ts": "export function wanted(): number { return 6; }\n",
  // In the area billing by a placement alone: chargeCard is, its neighbour is not.
  "src/util.ts": lines("export function chargeCard(): number { return 7; }", "export function unplaced(): number { return 8; }"),
  "src/old.ts": "export function removed(): number { return 9; }\n",
  "src/main.ts": lines('import { total } from "./shop/total.ts";', "console.log(total(1));"),
  "tests/refund.test.ts": lines('import { refund } from "../src/shop/deep/refund.ts";', "export function helper(): number { return refund(); }", "helper();"),
};

/** Each concept's anchors, by name. */
const CONCEPTS: Record<string, string[]> = {
  checkout: ["src/shop/total.ts#total", "src/shop/total.ts#unusedTotal", "src/shop/total.ts"],
  refunding: ["src/shop/deep/refund.ts#refund", "src/shop/deep/refund.ts#step", "src/shop/total.ts#unusedTotal"],
  "public api": ["src/shop/given.ts#given", "src/shop/total.ts#Order", "src/shop/total.ts#fileLocal"],
  wishes: ["src/shopping/list.ts#wanted"],
  charging: ["src/util.ts#chargeCard"],
  "not charging": ["src/util.ts#unplaced"],
  history: ["src/old.ts#removed", "tests/refund.test.ts#helper"],
};

let scratch: string;
const repos: Record<string, string> = {};

async function run(repo: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (t) => out.push(t), err: (t) => err.push(t), cwd: repo });
  return { code, out: out.join("\n"), err: errorsOf(err) };
}

async function index(repo: string, strategy: string): Promise<void> {
  const { code, err } = await run(repo, "index", "--strategy", strategy);
  expect(err).toBe("");
  expect(code).toBe(0);
}

/** Runs `ask` on the repo's graph, opened read-only. */
function onGraph<T>(repo: string, ask: (db: ReturnType<typeof openGraphDb>) => T): T {
  const db = openGraphDbReadOnly(repo);
  if (db === null) throw new Error(`no graph in ${repo}`);
  try {
    return ask(db);
  } finally {
    db.close();
  }
}

/** code_graph_concept_list's answer in `repo`: its text, whether it is an error, and its JSON when it is not. */
async function tool(repo: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; json: Record<string, any> }> {
  const result = await new GraphSession(repo).call("code_graph_concept_list", args);
  const text = (result.content[0] as { text: string }).text;
  const isError = result.isError === true;
  return { text, isError, json: isError ? {} : JSON.parse(text) };
}

const names = (concepts: { name: string }[]): string[] => concepts.map((c) => c.name).sort();

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-concept-queries-")));
  for (const strategy of ["name-based", "type-based"]) {
    const repo = path.join(scratch, strategy);
    repos[strategy] = repo;
    const commit = gitRepo(repo, FILES);
    await index(repo, strategy);
    const db = openGraphDb(repo);
    try {
      expect("area" in upsertArea(db, ACTOR, { name: "shop", purpose: "The shop.", include: ["src/shop/*.ts", "src/old.ts"], exclude: [] }, commit)).toBe(true);
      expect("area" in upsertArea(db, ACTOR, { name: "refunds", purpose: "Refunds.", include: ["src/shop/deep/**"], exclude: [], parent: "shop" }, commit)).toBe(true);
      expect("area" in upsertArea(db, ACTOR, { name: "billing", purpose: "Charges.", include: [], exclude: [], symbols: [{ path: "src/util.ts", qualifiedName: "chargeCard" }] }, commit)).toBe(true);
      for (const [name, anchors] of Object.entries(CONCEPTS)) {
        const written = upsertConcept(db, ACTOR, { name, kind: "flow", body: `How ${name} goes.`, anchors: anchors.map(parseAnchor) }, { repoDir: repo, commit });
        expect(written.missing).toEqual([]);
      }
    } finally {
      db.close();
    }
    rmSync(path.join(repo, "src/old.ts"));
    commitFiles(repo, {}, "drop the old file");
    await index(repo, strategy);
  }
  // A hundred concepts, each with a body far longer than its share of an answer.
  const many = path.join(scratch, "many");
  repos.many = many;
  const commit = gitRepo(many, { "src/a.ts": "export function a(): number { return 1; }\n" });
  await index(many, "name-based");
  const db = openGraphDb(many);
  try {
    for (let i = 0; i < 100; i++) {
      const name = `concept ${String(i).padStart(3, "0")}`;
      upsertConcept(db, ACTOR, { name, kind: "rule", body: `${name} holds. `.repeat(60), anchors: [parseAnchor("src/a.ts#a")] }, { repoDir: many, commit });
    }
  } finally {
    db.close();
  }
}, 600_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("a hundred concepts with long bodies", () => {
  /** Follows nextOffset to the end. */
  async function pages(args: Record<string, unknown>): Promise<{ count: number; names: string[] }> {
    const found: string[] = [];
    let offset: number | undefined;
    let count = 0;
    do {
      const { text, json } = await tool(repos.many!, { ...args, ...(offset === undefined ? {} : { offset }) });
      expect(text.length).toBeLessThanOrEqual(ANSWER_CAP);
      expect(json.total).toBe(100);
      found.push(...json.concepts.map((c: { name: string }) => c.name));
      expect(json.more).toBe(100 - found.length);
      expect(json.nextOffset).toBe(json.more > 0 ? found.length : undefined);
      offset = json.nextOffset;
      count++;
    } while (offset !== undefined && count < 101);
    return { count, names: found };
  }
  const ALL = Array.from({ length: 100 }, (_, i) => `concept ${String(i).padStart(3, "0")}`);

  test("the names alone page to all of them, none repeated or missed", async () => {
    const all = await pages({ names_only: true });
    expect(all).toEqual({ count: 1, names: ALL });
    expect(await pages({ names_only: true, limit: 30 })).toEqual({ count: 4, names: ALL });
    const { json } = await tool(repos.many!, { names_only: true, limit: 1 });
    expect(json.concepts).toEqual([{ name: "concept 000", kind: "rule", status: "verified", anchorCount: 1 }]);
  });

  test("the whole concepts page the same way, a page cut by size saying so and naming the next offset", async () => {
    const { json } = await tool(repos.many!, {});
    expect(json.answer_cut).toContain(`Ask again with offset ${json.nextOffset}`);
    const all = await pages({});
    expect(all.names).toEqual(ALL);
    expect(all.count).toBeGreaterThan(1);
    // A page both limited and cut still goes on where it stopped.
    expect((await pages({ limit: 40 })).names).toEqual(ALL);
  });
});

describe("a concept whose anchors alone pass the size of an answer", () => {
  test("is in the page cut, saying so, and the next page goes on after it", async () => {
    const repo = path.join(scratch, "anchors");
    const count = 600;
    const commit = gitRepo(repo, { "src/many.ts": Array.from({ length: count }, (_, i) => `export function step${i}(): void {}\n`).join("") });
    await index(repo, "name-based");
    const db = openGraphDb(repo);
    try {
      for (const [name, n, body] of [["a", 1, "Short."], ["b", count, "Many."], ["c", 1, "Short."], ["d", count, "Many and long. ".repeat(3000)], ["e", 1, "Short."]] as const) {
        const anchors = Array.from({ length: n }, (_, i) => ({ path: "src/many.ts", qualifiedName: `step${i}` }));
        expect(upsertConcept(db, ACTOR, { name, kind: "flow", body, anchors }, { repoDir: repo, commit }).missing).toEqual([]);
      }
    } finally {
      db.close();
    }
    const seen: string[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const { text, json } = await tool(repo, { offset });
      expect(text.length).toBeLessThanOrEqual(ANSWER_CAP);
      for (const concept of json.concepts) {
        seen.push(concept.name);
        if (!["b", "d"].includes(concept.name)) continue;
        expect(concept.anchors.length).toBeLessThan(count);
        expect(json.answer_cut).toContain("concepts[0].anchors");
        // The body of the one with both is cut too when its anchors' first row does not fit beside it.
        if (concept.name === "b") expect(concept).toMatchObject({ body: "Many.", anchors: expect.arrayContaining([expect.objectContaining({ qualifiedName: "step0" })]) });
      }
      offset = json.nextOffset;
    }
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
    // A page of that one concept, and the concept read by its name.
    expect((await tool(repo, { offset: 1, limit: 1 })).json.concepts.map((c: { name: string }) => c.name)).toEqual(["b"]);
    const named = await tool(repo, { name: "b" });
    expect(named.json.concepts[0]).toMatchObject({ name: "b", body: "Many." });
    expect(named.json.answer_cut).toContain("concepts[0].anchors");
  });
});

describe("the concepts of a place", () => {
  const at = (options: { path?: string; area?: string; query?: string }): string[] => onGraph(repos["name-based"]!, (db) => names(conceptPage(db, MAIN_LAYER, options).concepts));

  test("a file gives the concepts anchored on it or on a symbol of it", () => {
    expect(at({ path: "src/shop/total.ts" })).toEqual(["checkout", "public api", "refunding"]);
    expect(at({ path: "./src/shop/deep/refund.ts" })).toEqual(["refunding"]);
  });

  test("a folder gives those of every file under it, and none of a folder whose name starts alike", () => {
    expect(at({ path: "src/shop/" })).toEqual(["checkout", "public api", "refunding"]);
    expect(at({ path: "." })).toEqual(Object.keys(CONCEPTS).sort());
  });

  test("a file or a folder with no concept gives none, a file that is gone its concepts, and a mistyped path an error", () => {
    expect(at({ path: "src/main.ts" })).toEqual([]);
    expect(at({ path: "src/old.ts" })).toEqual(["history"]);
    expect(() => at({ path: "src/shpo" })).toThrow("no file or folder src/shpo in the code graph");
  });

  test("an area gives its own, those of the areas nested in it and those of the symbols placed in it", () => {
    expect(at({ area: "refunds" })).toEqual(["refunding"]);
    // `history` is there by the file the graph no longer holds, which shop's patterns hold.
    expect(at({ area: "shop" })).toEqual(["checkout", "history", "public api", "refunding"]);
    expect(at({ area: "billing" })).toEqual(["charging"]);
    expect(() => at({ area: "nope" })).toThrow(UnknownAreaError);
  });

  test("a path and an area ask for an anchor in both, and a query narrows them", () => {
    expect(at({ area: "shop", path: "src/shop/deep" })).toEqual(["refunding"]);
    expect(at({ area: "billing", path: "src/shop" })).toEqual([]);
    expect(at({ area: "shop", query: "PUBLIC" })).toEqual(["public api"]);
  });
});

describe("what the concepts leave out", () => {
  test("the files of a place no concept is anchored in, paged", () => {
    onGraph(repos["name-based"]!, (db) => {
      const files = (options: { path?: string; area?: string; limit?: number; offset?: number }) => conceptPage(db, MAIN_LAYER, { gaps: "files", ...options });
      expect(files({ area: "shop" })).toEqual({ files: ["src/shop/index.ts"], total: 1, offset: 0, limit: 200, more: 0 });
      expect(files({ area: "billing" }).files).toEqual([]);
      expect(files({ path: "src" }).files).toEqual(["src/main.ts", "src/shop/index.ts"]);
      expect(files({ path: "src", limit: 1 })).toMatchObject({ files: ["src/main.ts"], total: 2, more: 1, nextOffset: 1 });
      expect(files({ path: "src", limit: 1, offset: 1 }).files).toEqual(["src/shop/index.ts"]);
    });
  });

  test.each(["name-based", "type-based"])("the anchors no product code calls are those the dead-code listing has (%s)", (strategy) => {
    onGraph(repos[strategy]!, (db) => {
      const { anchors, total, more, notJudged, note } = conceptPage(db, MAIN_LAYER, { gaps: "anchors" });
      const anchored = new Set(Object.values(CONCEPTS).flat());
      const listed = (["unused", "test-only"] as const).flatMap((category) => deadCode(db, MAIN_LAYER, { category, limit: 200 }).rows).filter((row) => anchored.has(`${row.path}#${row.qualifiedName}`));
      expect(anchors.map(({ concepts, ...row }) => row)).toEqual(listed);
      const said = Object.fromEntries(anchors.map((row) => [row.qualifiedName, row.reachability]));
      expect(said).toEqual({ unusedTotal: "unused", wanted: "unused", chargeCard: "unused", unplaced: "unused", given: "re-export-only", refund: "test-only", step: "test-only-chain" });
      expect(anchors.find((row) => row.qualifiedName === "unusedTotal")!.concepts).toEqual(["checkout", "refunding"]);
      expect([total, more]).toEqual([7, 0]);
      // The file total.ts, the function removed, and the interface Order with the test's helper.
      expect(notJudged).toEqual({ files: 1, gone: 1, otherKinds: 2, unproven: 0 });
      expect(note).toContain("a lead to check");
      // The area narrows them as it narrows the dead-code listing.
      expect(conceptPage(db, MAIN_LAYER, { gaps: "anchors", area: "billing" }).anchors.map((row) => row.qualifiedName)).toEqual(["chargeCard"]);
      expect(conceptPage(db, MAIN_LAYER, { gaps: "anchors", path: "src/shop/deep" }).anchors.map((row) => row.qualifiedName)).toEqual(["refund", "step"]);
    });
  });

  test("an anchor an unproven use may reach is counted, not listed, as the dead-code listing counts it", async () => {
    const repo = path.join(scratch, "unproven");
    const commit = gitRepo(repo, {
      "src/till.ts": "export function charged(): number { return 1; }\n",
      "src/use.ts": lines("declare function load(): any;", "export function use(): number { return load().charged(); }", "use();"),
      "tests/till.test.ts": lines('import { charged } from "../src/till.ts";', "charged();"),
    });
    await index(repo, "name-based");
    const db = openGraphDb(repo);
    try {
      upsertConcept(db, ACTOR, { name: "till", kind: "rule", body: "A till.", anchors: [parseAnchor("src/till.ts#charged")] }, { repoDir: repo, commit });
      expect(deadCode(db, MAIN_LAYER, {}).testOnlyLeftOut).toBe(1);
      expect(conceptPage(db, MAIN_LAYER, { gaps: "anchors" })).toMatchObject({ anchors: [], total: 0, notJudged: { files: 0, gone: 0, otherKinds: 0, unproven: 1 } });
    } finally {
      db.close();
    }
  });
});

/**
 * A file for each way one name of a file is several symbols, each name beside whether its anchor is
 * a row, in use or not judged. What `src/uses.ts` and the test use of them is what tells them apart.
 */
const SAME_NAMES: Record<string, { text: string; anchors: Record<string, "row" | "in use" | "not judged"> }> = {
  // A function that returns a function of its own name: the inner one is used by the outer.
  "src/made.ts": { text: "export const made = () => {\n  return function made(): number { return 1; };\n};\n", anchors: { made: "row" } },
  "src/tested.ts": { text: "export const tested = () => {\n  return function tested(): number { return 2; };\n};\n", anchors: { tested: "row" } },
  "src/called.ts": { text: "export const called = () => {\n  return function called(): number { return 3; };\n};\n", anchors: { called: "in use" } },
  // The outer one is used and the inner one is not.
  "src/inner.ts": { text: "export function inner(): number {\n  function inner(): number { return 4; }\n  return 5;\n}\n", anchors: { inner: "row" } },
  // A production use the graph cannot prove may reach the outer one.
  "src/maybe.ts": { text: "export const maybe = () => {\n  return function maybe(): number { return 6; };\n};\n", anchors: { maybe: "not judged" } },
  "src/overloads.ts": { text: "export function idle(a: string): void;\nexport function idle(a: number): void;\nexport function idle(a: unknown): void {}\nexport function busy(a: string): void;\nexport function busy(a: number): void;\nexport function busy(a: unknown): void {}\n", anchors: { idle: "row", busy: "in use" } },
  "src/types.ts": { text: "export interface Idle { a: number }\nexport function Idle(): void {}\nexport interface Busy { a: number }\nexport function Busy(): void {}\nexport interface Alone { a: number }\n", anchors: { Idle: "row", Busy: "in use", Alone: "not judged" } },
  "src/accessors.ts": { text: "export class Box {\n  get idle(): number { return 7; }\n  set idle(n: number) {}\n  get busy(): number { return 8; }\n  set busy(n: number) {}\n}\n", anchors: { Box: "in use", "Box.idle": "row", "Box.busy": "in use" } },
};

describe("an anchor whose name several symbols of its file have", () => {
  test.each(["name-based", "type-based"])("is a row when the dead-code listing has any of them, else not judged or in use (%s)", async (strategy) => {
    const repo = path.join(scratch, `same-names-${strategy}`);
    const files = Object.fromEntries(Object.entries(SAME_NAMES).map(([file, { text }]) => [file, text]));
    const commit = gitRepo(repo, {
      ...files,
      "src/uses.ts": lines(
        'import { called } from "./called.ts";',
        'import { inner } from "./inner.ts";',
        'import { busy } from "./overloads.ts";',
        'import { Busy } from "./types.ts";',
        'import { Box } from "./accessors.ts";',
        "declare function load(): any;",
        "export function use(box: Box): number { busy(1); Busy(); called(); load().maybe(); return inner() + new Box().busy + box.busy; }",
        "use(new Box());",
      ),
      "tests/uses.test.ts": lines('import { tested } from "../src/tested.ts";', 'import { maybe } from "../src/maybe.ts";', "tested();", "maybe();"),
    });
    await index(repo, strategy);
    const db = openGraphDb(repo);
    try {
      for (const [file, { anchors }] of Object.entries(SAME_NAMES)) {
        const written = upsertConcept(db, ACTOR, { name: file, kind: "rule", body: "", anchors: Object.keys(anchors).map((name) => parseAnchor(`${file}#${name}`)) }, { repoDir: repo, commit });
        expect(written.missing).toEqual([]);
      }
      const listed = (["unused", "test-only"] as const).flatMap((category) => deadCode(db, MAIN_LAYER, { category, limit: 200 }).rows);
      const several: string[] = [];
      for (const [file, { anchors }] of Object.entries(SAME_NAMES)) {
        const page = conceptPage(db, MAIN_LAYER, { gaps: "anchors", path: file });
        const said = (state: string) => Object.keys(anchors).filter((name) => anchors[name] === state).sort();
        const dead = listed.filter((row) => row.path === file && row.qualifiedName in anchors);
        // One row for each name the listing has, the first of its rows.
        expect(page.anchors.map(({ concepts, ...row }) => row)).toEqual(dead.filter((row, i) => dead.findIndex((other) => other.qualifiedName === row.qualifiedName) === i));
        expect([file, page.anchors.map((row) => row.qualifiedName).sort()]).toEqual([file, said("row")]);
        const { files: onFile, gone, otherKinds, unproven } = page.notJudged;
        expect([file, onFile + gone + otherKinds + unproven]).toEqual([file, said("not judged").length]);
        for (const name of Object.keys(anchors)) {
          const count = db.query("SELECT count(*) AS n FROM symbols WHERE layer = ? AND path = ? AND qualified_name = ?").get(MAIN_LAYER, file, name) as { n: number };
          if (count.n > 1) several.push(name);
        }
      }
      // The fixture does hold the pairs it is for.
      expect(several).toEqual(expect.arrayContaining(["made", "tested", "called", "inner", "maybe", "Idle", "Busy", "Box.idle", "Box.busy"]));
    } finally {
      db.close();
    }
  });
});

describe("the tool and the command", () => {
  const repo = (): string => repos["name-based"]!;

  test("the old fields alone give the old answer, a list with paging fields beside it", async () => {
    const all: Concept[] = onGraph(repo(), (db) => listConcepts(db));
    expect((await tool(repo(), {})).json).toMatchObject({ concepts: all, total: all.length, offset: 0, more: 0 });
    const some = onGraph(repo(), (db) => listConcepts(db, "charging"));
    expect(names(some)).toEqual(["charging", "not charging"]);
    expect((await tool(repo(), { query: "charging" })).json.concepts).toEqual(some);
    const one = (await tool(repo(), { name: "charging" })).json;
    expect(one.concepts).toEqual(some.filter((c) => c.name === "charging"));
    expect(Object.keys(one)).not.toContain("total");
  });

  test("the tool, the command's --json and the query answer alike", async () => {
    const asked: [Record<string, unknown>, string[]][] = [
      [{ area: "shop", names_only: true }, ["--area", "shop", "--names-only"]],
      [{ path: "src/shop/deep" }, ["--path", "src/shop/deep"]],
      [{ gaps: "files", path: "src", limit: 1 }, ["--gaps", "files", "--path", "src", "--limit", "1"]],
      [{ gaps: "anchors", offset: 2 }, ["--gaps", "anchors", "--offset", "2"]],
      [{ name: "charging" }, ["--name", "charging"]],
    ];
    for (const [args, options] of asked) {
      const { code, out } = await run(repo(), "concept", "list", "--json", ...options);
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual((await tool(repo(), args)).json);
    }
    const queried = onGraph(repo(), (db) => conceptPage(db, MAIN_LAYER, { area: "shop", namesOnly: true }));
    const { concepts, total }: ConceptPaging & { concepts: unknown[] } = queried;
    expect((await tool(repo(), { area: "shop", names_only: true })).json).toMatchObject({ concepts, total });
  });

  test("the command's text names each concept, each file, and each anchor with who uses it", async () => {
    const text = async (...options: string[]) => (await run(repo(), "concept", "list", ...options)).out;
    expect(await text("--names-only", "--limit", "1")).toContain("\nhistory  (flow, broken, 2 anchors)\n…and 6 more of 7; pass --offset 1.");
    expect(await text("--name", "history")).toContain("\n  How history goes.\n  - src/old.ts#removed  gone\n  - tests/refund.test.ts#helper");
    expect(await text("--gaps", "files", "--area", "shop")).toContain("\nFiles with no concept: 1\n  src/shop/index.ts");
    expect(await text("--gaps", "anchors", "--area", "billing")).toContain("\n  unused           chargeCard  src/util.ts:1  0 unresolved of its name  concepts: charging\nNot judged: 0 on a file");
    expect(await text("--path", "src/main.ts")).toContain("\nNo concepts.");
  });

  test("a wrong option or a mistyped place is refused, with what to do", async () => {
    expect(await run(repo(), "concept")).toMatchObject({ code: 2, err: expect.stringContaining("needs a subcommand") });
    expect(await run(repo(), "concept", "drop")).toMatchObject({ code: 2, err: expect.stringContaining("no subcommand drop") });
    expect(await run(repo(), "concept", "list", "--gaps", "areas")).toMatchObject({ code: 2, err: expect.stringContaining("one of files, anchors") });
    expect(await run(repo(), "concept", "list", "--gaps", "files", "--names-only")).toMatchObject({ code: 2 });
    expect(await run(repo(), "concept", "list", "--name", "charging", "--limit", "1")).toMatchObject({ code: 2 });
    expect(await run(repo(), "concept", "list", "--name", "nope")).toMatchObject({ code: 1, err: expect.stringContaining('no concept "nope"') });
    expect(await run(repo(), "concept", "list", "--path", "nowhere")).toMatchObject({ code: 1, err: expect.stringContaining("no file or folder nowhere") });
    expect((await run(repo(), "concept", "list", "--help")).out).toStartWith("Usage: code-graph concept list");
    expect(await tool(repo(), { name: "charging", path: "src" })).toMatchObject({ isError: true, text: expect.stringContaining("takes no path with it") });
    expect(await tool(repo(), { gaps: "files", query: "x" })).toMatchObject({ isError: true });
    expect(await tool(repo(), { area: "nope" })).toMatchObject({ isError: true, text: expect.stringContaining("no area nope") });
  });
});
