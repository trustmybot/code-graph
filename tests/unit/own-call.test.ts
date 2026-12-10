// A call a language tool proves runs code of the named symbol it is written in (CODE_GRAPH.md, "A
// call proven to run code of its own named symbol is resolved, with no edge"): the tool answers
// `{ call: 'own' }`, and the build stores the call resolved, with no target and no edge from the
// symbol to itself; resolved plus external plus unresolved still equals the calls written, and the
// card names the symbol itself as the call's definition. The tool here is rust-analyzer's adapter
// with its answers replaced, on a stand-in rust-analyzer on PATH, so the test needs no Rust tools.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, type BuildStats } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import type { OpenedTool, ToolAnswer } from "../../src/languages/contract.ts";
import { rustAnalyzer } from "../../src/languages/rust/tool.ts";
import { callCounts, lookupSymbol } from "../../src/lookups.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";

setDefaultTimeout(30_000);

const CARGO_TOML = '[package]\nname = "orchard"\nversion = "0.1.0"\nedition = "2021"\n';

const LIB = [
  "pub fn walk(n: u32) -> u32 {", //       1
  "    let step = |i: u32| i + 1;", //     2
  "    let twice = || step(1) + step(2);", // 3
  "    if n == 0 { step(0) } else { walk(n - 1) + twice() + far(n) }", // 4
  "}", //                                  5
  "",
].join("\n");

let project: string;
let bin: string;
let db: Database;
let stats: BuildStats;
const realOpen = rustAnalyzer.open;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-own-call-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-own-call-bin-")));
  // A rust-analyzer on PATH, so the build finds a copy; its answers are the stand-in's below.
  writeFileSync(path.join(bin, "rust-analyzer"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'rust-analyzer 1.95.0 (fake 2026-01-01)'; exit 0; fi\nexit 1\n");
  chmodSync(path.join(bin, "rust-analyzer"), 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  // `step` and `twice` are local closures: own; `walk` is the recursive call; `far` is unresolved.
  const opened: OpenedTool = {
    answer(input) {
      const walk = input.nodes.findIndex((n) => n.name === "walk");
      return input.calls.map((c): ToolAnswer => (c.name === "walk" ? { nodes: [walk] } : c.name === "far" ? { state: "unresolved" } : { call: "own" }));
    },
  };
  rustAnalyzer.open = () => opened;
  git(project, "init", "-q", "-b", "main");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, "Cargo.toml": CARGO_TOML, "src/lib.rs": LIB });
  db = openGraphDb(project, null);
  stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
});

afterAll(() => {
  rustAnalyzer.open = realOpen;
  db?.close();
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

type Row = { src_id: number; dst_id: number | null; dst_name: string; call_state: string; resolution: string };
const callRows = (): Row[] => db.query("SELECT src_id, dst_id, dst_name, call_state, resolution FROM edges WHERE layer = 'b' AND call_state IS NOT NULL ORDER BY pos").all() as Row[];

test("an own call is stored resolved, resolution exact, with no target, and only the recursive call has an edge to its own symbol", () => {
  const rows = callRows();
  const own = rows.filter((r) => r.dst_name === "step" || r.dst_name === "twice");
  expect(own).toHaveLength(4);
  for (const r of own) expect(r).toMatchObject({ dst_id: null, call_state: "resolved", resolution: "exact" });
  expect(rows.filter((r) => r.dst_id !== null && r.dst_id === r.src_id).map((r) => r.dst_name)).toEqual(["walk"]);
  expect(rows.find((r) => r.dst_name === "far")).toMatchObject({ dst_id: null, call_state: "unresolved", resolution: "unresolved" });
});

test("the layer counts an own call as no unresolved call, and the three states add up to the calls written", () => {
  expect(stats.unresolved).toBe(1);
  const [walk] = lookupSymbol(db, "b", "walk", "src/lib.rs").cards;
  const row = db.query("SELECT id FROM symbols WHERE layer = 'b' AND qualified_name = 'walk'").get() as { id: number };
  // step three times, twice, walk and far: six calls, one in the closure `twice`, which walk owns.
  expect(callCounts(db, row.id)).toEqual({ resolved: 5, external: 0, unresolved: 1 });
  expect(walk!.calls).toEqual({ resolved: 5, external: 0, unresolved: 1 });
});

test("the card names the symbol the call is written in as an own call's definition, with its file", () => {
  const [walk] = lookupSymbol(db, "b", "walk", "src/lib.rs").cards;
  const step = walk!.callees.find((c) => c.name === "step");
  expect(step).toMatchObject({ target: { qualifiedName: "walk", path: "src/lib.rs" }, own: 1 });
  const recursive = walk!.callees.find((c) => c.name === "walk");
  expect(recursive?.target).toEqual({ qualifiedName: "walk", path: "src/lib.rs" });
  expect(recursive?.own).toBeUndefined();
});
