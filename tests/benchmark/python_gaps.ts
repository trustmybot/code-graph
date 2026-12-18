// Each tool's gaps (docs/RUST_MIGRATION.md, "Step 7: each tool's gaps"): one runtime key scored on
// the Rust graph, type-based, as Step 5 scores it, with every runtime call the graph misses written
// out for python_gaps.py to classify by cause. The tool and its modules are those the environment
// chooses: CODE_GRAPH_PYTHON_TOOL and CODE_GRAPH_PYTHON_MODULES (rust/tools/src/python_types.rs).
//
// bun tests/benchmark/python_gaps.ts <repo folder> <commit> <runtime key> <misses file>
// Prints the score as one JSON line: recall, must precision as judged, and the build's time. Writes
// one JSON line per missed call to the misses file: the caller, the line, the callees, the line's
// text, and what the graph links, leaves unresolved or links by a may edge there.
import { writeFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { languageTexts, withGraph } from "./graph.ts";
import { graphCallSiteLinks, graphMayLinks, namedAround, runtimeCalls, runtimeNodes, scoreRuntime } from "./python.ts";
import { readRuntime } from "./python_runtime.ts";

type Symbol = { path: string; q: string; kind: string };

/** Every runtime call the graph misses, counted as runtime edge recall counts it (score.ts). */
export function missedCalls(db: Database, edges: Parameters<typeof runtimeCalls>[0], texts: ReadonlyMap<string, string>): object[] {
  const nodes = runtimeNodes(db);
  const calls = runtimeCalls(edges, nodes);
  const links = graphCallSiteLinks(db, nodes);
  const around = namedAround(db);
  const at = new Set(links.map((g) => `${g.src}:${g.line}:${g.dst}`));
  const pairs = new Map<string, number[]>();
  for (const g of links) pairs.set(`${g.src}:${g.dst}`, [...(pairs.get(`${g.src}:${g.dst}`) ?? []), g.line]);
  const onLine = (rows: readonly { src: number; line: number; dst: number }[]) => {
    const by = new Map<string, number[]>();
    for (const g of rows) by.set(`${g.src}:${g.line}`, [...(by.get(`${g.src}:${g.line}`) ?? []), g.dst]);
    return by;
  };
  const linkedAt = onLine(links);
  const mayAt = onLine(graphMayLinks(db, nodes));
  const symbol = db.query("SELECT path, qualified_name AS q, kind FROM symbols WHERE id = ?");
  const info = (id: number) => symbol.get(id) as Symbol | null;
  const named = (id: number) => {
    const s = info(id);
    return s === null ? `?${id}` : `${s.path}:${s.q}`;
  };
  const unresolved = new Map<string, string[]>();
  for (const r of db.query("SELECT src_id AS src, line, dst_name AS name, coalesce(call_state, '') || ':' || coalesce(reason, '') AS why FROM edges WHERE dst_id IS NULL").all() as { src: number; line: number; name: string; why: string }[]) {
    unresolved.set(`${r.src}:${r.line}`, [...(unresolved.get(`${r.src}:${r.line}`) ?? []), `${r.name}|${r.why}`]);
  }
  const out: object[] = [];
  const seen = new Set<string>();
  for (const c of calls) {
    if ("unmapped" in c) continue;
    const key = `${c.caller}:${c.line}:${[...c.callees].sort((a, b) => a - b).join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [first, last] = c.lines ?? [c.line, c.line];
    const linked = (dst: number) => at.has(`${c.caller}:${c.line}:${dst}`) || (pairs.get(`${c.caller}:${dst}`) ?? []).some((line) => line >= first && line <= last);
    const rolled = c.callees.flatMap((dst) => (around.has(dst) ? [around.get(dst)!] : []));
    if (c.callees.some(linked) || rolled.some(linked)) continue;
    const caller = info(c.caller)!;
    const text = (texts.get(caller.path) ?? "").split("\n").slice(first - 1, last).join("\\n").trim().slice(0, 200);
    const callees = c.callees.map((dst) => {
      const s = info(dst)!;
      return { q: s.q, path: s.path, kind: s.kind, nested: around.has(dst) ? named(around.get(dst)!) : null };
    });
    const here = `${c.caller}:${c.line}`;
    out.push({ caller: `${caller.path}:${caller.q}`, line: c.line, callees, text, graph: (linkedAt.get(here) ?? []).map(named), unresolved: unresolved.get(here) ?? [], may: (mayAt.get(here) ?? []).map(named) });
  }
  return out;
}

if (import.meta.main) {
  const [folder, commit, key, missesFile] = process.argv.slice(2);
  if (folder === undefined || commit === undefined || key === undefined || missesFile === undefined) {
    throw new Error("usage: bun tests/benchmark/python_gaps.ts <repo folder> <commit> <runtime key> <misses file>");
  }
  const runtime = readRuntime(key, commit);
  if ("error" in runtime) throw new Error(runtime.error);
  const score = await withGraph(folder, commit, { strategy: "type-based" }, (db, ms) => {
    const texts = languageTexts(folder, commit, new Set(["python"]) as never);
    const s = scoreRuntime(db, runtime, texts);
    const missed = missedCalls(db, runtime.edges, texts);
    writeFileSync(missesFile, missed.map((m) => `${JSON.stringify({ repo: key, ...m })}\n`).join(""));
    return { repo: key, n: s.recall.n, of: s.recall.of, missed: missed.length, right: s.must.asJudged.right, contradicted: s.must.asJudged.contradicted, ms };
  });
  console.log(JSON.stringify(score));
}
